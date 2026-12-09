using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.NetworkInformation;
using System.Net.Sockets;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Xml;

namespace MeshTalk
{
    // Asks the home router to let a call in: PCP, NAT-PMP or UPnP IGD, the standard ways routers
    // open a port on request. A mapping lasts while its connection lives, is renewed before its
    // lease runs out and is removed at the end; if the app dies, the router drops it with the lease.
    internal sealed class PortMapper : IDisposable
    {
        const int Lease = 3600, PmpPort = 5351;
        sealed class Mapping
        {
            public IPAddress Inside; public IPAddress Gateway; public int Port, External; public string Via;
            public IPAddress Address; public Timer Renew;
        }
        readonly Dictionary<int, Mapping> active = new Dictionary<int, Mapping>();
        readonly SemaphoreSlim one = new SemaphoreSlim(1, 1);
        // Tests point these at a stand-in router; normally both come from the network itself.
        readonly IPEndPoint pmpTarget = Endpoint(Environment.GetEnvironmentVariable("MESHTALK_GATEWAY"));
        readonly Uri upnpTarget = Uri.TryCreate(Environment.GetEnvironmentVariable("MESHTALK_UPNP") ?? "", UriKind.Absolute, out var u) ? u : null;
        string method; // what worked on this network: "pcp", "natpmp", "upnp" or "none"
        Uri control; string service;
        volatile bool disposed;

        static IPEndPoint Endpoint(string text)
        {
            if (string.IsNullOrEmpty(text)) return null;
            var parts = text.Split(':');
            return IPAddress.TryParse(parts[0], out var ip) ? new IPEndPoint(ip, parts.Length > 1 ? int.Parse(parts[1]) : PmpPort) : null;
        }

        /// <summary>The network changed: the next request finds out again what the router speaks.</summary>
        public void Forget() { method = null; control = null; service = null; }

        public async Task<object> Map(string insideText, int port)
        {
            if (!IPAddress.TryParse(insideText, out var inside) || !Private(inside) || port < 1024 || port > 65535) throw new ArgumentException();
            await one.WaitAsync();
            try
            {
                if (disposed) return null;
                if (active.TryGetValue(port, out var known)) return Result(known);
                var gateway = pmpTarget?.Address ?? GatewayOf(inside);
                if (gateway == null) return null;
                var m = new Mapping { Inside = inside, Gateway = gateway, Port = port };
                if (!await Open(m, port) || disposed) return null;
                if (!Public(m.Address) && pmpTarget == null && upnpTarget == null)
                {
                    // Another router or the provider sits behind this one: the port would lead nowhere.
                    await Close(m);
                    method = "none";
                    return null;
                }
                m.Renew = new Timer(_ => { var __ = Refresh(port); }, null, Lease * 1000 / 2, Lease * 1000 / 2);
                active[port] = m;
                return Result(m);
            }
            finally { one.Release(); }
        }

        public async Task Unmap(int port)
        {
            await one.WaitAsync();
            try
            {
                if (!active.TryGetValue(port, out var m)) return;
                active.Remove(port);
                m.Renew.Dispose();
                await Close(m);
            }
            finally { one.Release(); }
        }

        static object Result(Mapping m) => new { ip = m.Address.ToString(), port = m.External, via = m.Via };

        async Task Refresh(int port)
        {
            await one.WaitAsync();
            try { if (!disposed && active.TryGetValue(port, out var m)) await Open(m, m.External, m.Via); }
            catch { }
            finally { one.Release(); }
        }

        async Task<bool> Open(Mapping m, int wanted, string only = null)
        {
            if (method == "none" && only == null) return false;
            foreach (var via in only != null ? new[] { only } : method != null ? new[] { method } : new[] { "pcp", "natpmp", "upnp" })
            {
                bool done = false;
                try
                {
                    if (via == "upnp") done = await UpnpOpen(m, wanted);
                    else done = await PmpOpen(m, wanted, via == "pcp");
                }
                catch (Exception e) when (e is SocketException || e is WebException || e is IOException || e is XmlException || e is FormatException) { }
                if (done) { m.Via = method = via; return true; }
            }
            if (only == null) method = "none";
            return false;
        }

        Task Close(Mapping m) => m.Via == "upnp" ? UpnpClose(m) : PmpOpen(m, 0, m.Via == "pcp", 0);

        // ---- PCP and NAT-PMP: one small UDP exchange with the gateway on port 5351.

        static readonly Random random = new Random();
        async Task<bool> PmpOpen(Mapping m, int wanted, bool pcp, int life = Lease)
        {
            var target = pmpTarget ?? new IPEndPoint(m.Gateway, PmpPort);
            byte[] request;
            var nonce = new byte[12];
            lock (random) random.NextBytes(nonce);
            if (pcp)
            {
                request = new byte[60];
                request[0] = 2; request[1] = 1; // version 2, MAP
                Be(request, 4, (uint)life);
                Buffer.BlockCopy(Mapped(m.Inside), 0, request, 8, 16);
                Buffer.BlockCopy(nonce, 0, request, 24, 12);
                request[36] = 17; // UDP
                Be16(request, 40, m.Port);
                Be16(request, 42, wanted);
                Buffer.BlockCopy(Mapped(life > 0 && m.Address != null ? m.Address : IPAddress.Any), 0, request, 44, 16);
            }
            else
            {
                if (life > 0 && m.Address == null)
                {
                    // NAT-PMP tells the public address separately.
                    var a = await Exchange(target, new byte[] { 0, 0 }, r => r.Length >= 12 && r[0] == 0 && r[1] == 128);
                    if (a == null || Be16(a, 2) != 0) return false;
                    m.Address = new IPAddress(new[] { a[8], a[9], a[10], a[11] });
                }
                request = new byte[12];
                request[1] = 1; // version 0, map UDP
                Be16(request, 4, m.Port);
                Be16(request, 6, wanted);
                Be(request, 8, (uint)life);
            }
            var reply = await Exchange(target, request, r => pcp
                ? r.Length >= 60 && r[0] == 2 && r[1] == 0x81 && r.Skip(24).Take(12).SequenceEqual(nonce)
                : r.Length >= 16 && r[0] == 0 && r[1] == 129 && Be16(r, 8) == m.Port);
            if (reply == null || life == 0) return false;
            if (pcp)
            {
                if (reply[3] != 0) return false;
                m.External = Be16(reply, 42);
                var ip = new byte[16];
                Buffer.BlockCopy(reply, 44, ip, 0, 16);
                var address = new IPAddress(ip);
                m.Address = address.IsIPv4MappedToIPv6 ? address.MapToIPv4() : address;
            }
            else
            {
                if (Be16(reply, 2) != 0) return false;
                m.External = Be16(reply, 10);
            }
            return m.External > 0 && m.Address != null && m.Address.AddressFamily == AddressFamily.InterNetwork;
        }

        static async Task<byte[]> Exchange(IPEndPoint target, byte[] request, Func<byte[], bool> fits)
        {
            using (var udp = new UdpClient(AddressFamily.InterNetwork))
            {
                // Two quick tries: a router that speaks it answers within milliseconds.
                Task<UdpReceiveResult> receive = null;
                try
                {
                    foreach (var wait in new[] { 250, 500 })
                    {
                        await udp.SendAsync(request, request.Length, target);
                        var until = Environment.TickCount + wait;
                        while (true)
                        {
                            int left = until - Environment.TickCount;
                            if (left <= 0) break;
                            receive = receive ?? udp.ReceiveAsync();
                            if (await Task.WhenAny(receive, Task.Delay(left)) != receive) break;
                            var done = receive;
                            receive = null;
                            UdpReceiveResult r;
                            try { r = await done; } catch (SocketException) { break; } // port closed: nothing listens there
                            if (r.RemoteEndPoint.Address.Equals(target.Address) && fits(r.Buffer)) return r.Buffer;
                        }
                    }
                    return null;
                }
                finally { if (receive != null) Observe(receive); }
            }
        }

        static void Observe(Task t) => t.ContinueWith(x => { var _ = x.Exception; }, TaskContinuationOptions.OnlyOnFaulted);

        // ---- UPnP IGD: find the router's description, then ask its WAN service over SOAP.

        async Task<bool> UpnpOpen(Mapping m, int wanted)
        {
            if (control == null && !await UpnpFind(m)) return false;
            if (m.Address == null)
            {
                var ext = await Soap("GetExternalIPAddress", "");
                if (ext.code != 200 || !IPAddress.TryParse(Field(ext.body, "NewExternalIPAddress"), out var address)) return false;
                m.Address = address;
            }
            int lease = Lease;
            for (int attempt = 0; attempt < 4; attempt++)
            {
                var r = await Soap("AddPortMapping",
                    "<NewRemoteHost></NewRemoteHost><NewExternalPort>" + wanted + "</NewExternalPort><NewProtocol>UDP</NewProtocol>" +
                    "<NewInternalPort>" + m.Port + "</NewInternalPort><NewInternalClient>" + m.Inside + "</NewInternalClient>" +
                    "<NewEnabled>1</NewEnabled><NewPortMappingDescription>Mira</NewPortMappingDescription><NewLeaseDuration>" + lease + "</NewLeaseDuration>");
                if (r.code == 200) { m.External = wanted; return true; }
                var error = Field(r.body, "errorCode");
                if (error == "725" && lease != 0) lease = 0; // the router only keeps mappings until it is told to drop them
                else if (error == "718") lock (random) wanted = random.Next(20000, 60000); // that outside port is taken
                else return false;
            }
            return false;
        }

        async Task UpnpClose(Mapping m)
        {
            if (control == null) return;
            await Soap("DeletePortMapping", "<NewRemoteHost></NewRemoteHost><NewExternalPort>" + m.External + "</NewExternalPort><NewProtocol>UDP</NewProtocol>");
        }

        async Task<bool> UpnpFind(Mapping m)
        {
            var places = new List<Uri>();
            if (upnpTarget != null) places.Add(upnpTarget);
            else places.AddRange(await Search(m.Inside, m.Gateway));
            foreach (var place in places)
            {
                var (code, body) = await Http(place, null, null);
                if (code != 200) continue;
                var doc = new XmlDocument { XmlResolver = null };
                using (var reader = XmlReader.Create(new StringReader(body), new XmlReaderSettings { DtdProcessing = DtdProcessing.Prohibit, XmlResolver = null }))
                    doc.Load(reader);
                var baseText = doc.SelectSingleNode("//*[local-name()='URLBase']")?.InnerText.Trim();
                var root = Uri.TryCreate(baseText ?? "", UriKind.Absolute, out var b) ? b : place;
                foreach (XmlNode node in doc.SelectNodes("//*[local-name()='service']"))
                {
                    var type = node.SelectSingleNode("*[local-name()='serviceType']")?.InnerText.Trim() ?? "";
                    var path = node.SelectSingleNode("*[local-name()='controlURL']")?.InnerText.Trim();
                    if (path == null || !(type.StartsWith("urn:schemas-upnp-org:service:WANIPConnection:") || type.StartsWith("urn:schemas-upnp-org:service:WANPPPConnection:"))) continue;
                    var url = new Uri(root, path);
                    // Only the router itself may be told to open ports, never another device on the network.
                    if (upnpTarget == null && url.Host != m.Gateway.ToString()) continue;
                    control = url; service = type;
                    return true;
                }
            }
            return false;
        }

        static async Task<List<Uri>> Search(IPAddress inside, IPAddress gateway)
        {
            var found = new List<Uri>();
            using (var udp = new UdpClient(new IPEndPoint(inside, 0)))
            {
                var group = new IPEndPoint(IPAddress.Parse("239.255.255.250"), 1900);
                foreach (var st in new[] { "urn:schemas-upnp-org:device:InternetGatewayDevice:1", "urn:schemas-upnp-org:service:WANIPConnection:1", "urn:schemas-upnp-org:service:WANPPPConnection:1" })
                {
                    var q = Encoding.ASCII.GetBytes("M-SEARCH * HTTP/1.1\r\nHOST: 239.255.255.250:1900\r\nMAN: \"ssdp:discover\"\r\nMX: 1\r\nST: " + st + "\r\n\r\n");
                    await udp.SendAsync(q, q.Length, group);
                }
                // The router answers within MX = 1 second; its first answer is all we need.
                var until = Environment.TickCount + 1600;
                while (found.Count == 0)
                {
                    int left = until - Environment.TickCount;
                    if (left <= 0) break;
                    var receive = udp.ReceiveAsync();
                    if (await Task.WhenAny(receive, Task.Delay(left)) != receive) { Observe(receive); break; }
                    UdpReceiveResult r;
                    try { r = await receive; } catch (SocketException) { continue; }
                    if (!r.RemoteEndPoint.Address.Equals(gateway)) continue;
                    foreach (var line in Encoding.ASCII.GetString(r.Buffer).Split('\n'))
                        if (line.StartsWith("location:", StringComparison.OrdinalIgnoreCase)
                            && Uri.TryCreate(line.Substring(9).Trim(), UriKind.Absolute, out var loc) && loc.Scheme == Uri.UriSchemeHttp
                            && loc.Host == gateway.ToString() && !found.Contains(loc))
                            found.Add(loc);
                }
            }
            return found;
        }

        Task<(int code, string body)> Soap(string action, string args) => Http(control, service + "#" + action,
            "<?xml version=\"1.0\"?><s:Envelope xmlns:s=\"http://schemas.xmlsoap.org/soap/envelope/\" s:encodingStyle=\"http://schemas.xmlsoap.org/soap/encoding/\">" +
            "<s:Body><u:" + action + " xmlns:u=\"" + service + "\">" + args + "</u:" + action + "></s:Body></s:Envelope>");

        static async Task<(int code, string body)> Http(Uri url, string soapAction, string body)
        {
            var exchange = HttpOnce(url, soapAction, body);
            if (await Task.WhenAny(exchange, Task.Delay(3000)) == exchange) return await exchange;
            Observe(exchange);
            return (0, "");
        }

        static async Task<(int code, string body)> HttpOnce(Uri url, string soapAction, string body)
        {
            var request = (HttpWebRequest)WebRequest.Create(url);
            request.Proxy = null;
            request.AllowAutoRedirect = false;
            request.Timeout = request.ReadWriteTimeout = 2500;
            if (body != null)
            {
                request.Method = "POST";
                request.ContentType = "text/xml; charset=\"utf-8\"";
                request.Headers.Add("SOAPAction", "\"" + soapAction + "\"");
                var bytes = Encoding.UTF8.GetBytes(body);
                request.ContentLength = bytes.Length;
                using (var s = await request.GetRequestStreamAsync()) await s.WriteAsync(bytes, 0, bytes.Length);
            }
            HttpWebResponse response;
            try { response = (HttpWebResponse)await request.GetResponseAsync(); }
            catch (WebException e) when (e.Response is HttpWebResponse failed) { response = failed; }
            using (response)
            using (var stream = response.GetResponseStream())
            {
                // Router pages are small; anything bigger is not what we asked for.
                var buffer = new MemoryStream();
                var chunk = new byte[8192];
                int n;
                while ((n = await stream.ReadAsync(chunk, 0, chunk.Length)) > 0)
                {
                    buffer.Write(chunk, 0, n);
                    if (buffer.Length > 65536) return (0, "");
                }
                return ((int)response.StatusCode, Encoding.UTF8.GetString(buffer.ToArray()));
            }
        }

        static string Field(string xml, string name)
        {
            int a = xml.IndexOf("<" + name + ">", StringComparison.Ordinal);
            if (a < 0) return null;
            a += name.Length + 2;
            int b = xml.IndexOf("</" + name + ">", a, StringComparison.Ordinal);
            return b < 0 ? null : xml.Substring(a, b - a).Trim();
        }

        // ---- Addresses.

        static IPAddress GatewayOf(IPAddress inside)
        {
            foreach (var nic in NetworkInterface.GetAllNetworkInterfaces())
            {
                if (nic.OperationalStatus != OperationalStatus.Up) continue;
                var p = nic.GetIPProperties();
                if (!p.UnicastAddresses.Any(a => a.Address.Equals(inside))) continue;
                return p.GatewayAddresses.Select(g => g.Address)
                    .FirstOrDefault(g => g.AddressFamily == AddressFamily.InterNetwork && !g.Equals(IPAddress.Any));
            }
            return null;
        }

        /// <summary>Home and office networks: 10/8, 172.16/12, 192.168/16.</summary>
        internal static bool Private(IPAddress ip)
        {
            if (ip.AddressFamily != AddressFamily.InterNetwork) return false;
            var b = ip.GetAddressBytes();
            return b[0] == 10 || (b[0] == 172 && b[1] >= 16 && b[1] < 32) || (b[0] == 192 && b[1] == 168);
        }

        static bool Public(IPAddress ip)
        {
            if (ip == null || ip.AddressFamily != AddressFamily.InterNetwork || Private(ip)) return false;
            var b = ip.GetAddressBytes();
            return !(b[0] == 0 || b[0] == 127 || b[0] >= 224 || (b[0] == 100 && b[1] >= 64 && b[1] < 128) || (b[0] == 169 && b[1] == 254));
        }

        static byte[] Mapped(IPAddress ip)
        {
            var b = new byte[16];
            b[10] = b[11] = 0xff;
            Buffer.BlockCopy(ip.GetAddressBytes(), 0, b, 12, 4);
            return b;
        }

        static void Be(byte[] b, int at, uint v) { b[at] = (byte)(v >> 24); b[at + 1] = (byte)(v >> 16); b[at + 2] = (byte)(v >> 8); b[at + 3] = (byte)v; }
        static void Be16(byte[] b, int at, int v) { b[at] = (byte)(v >> 8); b[at + 1] = (byte)v; }
        static int Be16(byte[] b, int at) => (b[at] << 8) | b[at + 1];

        public void Dispose()
        {
            if (disposed) return;
            disposed = true;
            List<Mapping> left;
            lock (active) { left = active.Values.ToList(); active.Clear(); }
            foreach (var m in left) m.Renew.Dispose();
            // Closing the app: tell the router at once, but never hold up the exit for long.
            try { Task.WaitAll(left.Select(m => Task.Run(() => Close(m))).ToArray(), 1500); } catch { }
        }
    }
}
