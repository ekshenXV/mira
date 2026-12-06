using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Linq;
using System.Net;
using System.Net.NetworkInformation;
using System.Net.Sockets;
using System.Text;
using System.Threading.Tasks;

namespace MeshTalk
{
    internal sealed class Discovery : IDisposable
    {
        const int Port = 47192;
        static readonly IPAddress Group = IPAddress.Parse("239.192.47.92");
        readonly List<UdpClient> senders = new List<UdpClient>();
        UdpClient receiver;
        readonly Stopwatch clock = Stopwatch.StartNew();
        double tokens = 120, previous;
        bool sending;
        readonly Queue<byte[]> queue = new Queue<byte[]>();
        public Discovery(Action<string> receive)
        {
            try
            {
                receiver = new UdpClient(AddressFamily.InterNetwork);
                receiver.ExclusiveAddressUse = false;
                receiver.Client.SetSocketOption(SocketOptionLevel.Socket, SocketOptionName.ReuseAddress, true);
                receiver.Client.Bind(new IPEndPoint(IPAddress.Any, Port));
                foreach (var nic in NetworkInterface.GetAllNetworkInterfaces().Where(n => n.OperationalStatus == OperationalStatus.Up && n.SupportsMulticast))
                {
                    foreach (var item in nic.GetIPProperties().UnicastAddresses.Where(i => i.Address.AddressFamily == AddressFamily.InterNetwork))
                    {
                        UdpClient tx = null;
                        try
                        {
                            receiver.JoinMulticastGroup(Group, item.Address);
                            tx = new UdpClient(new IPEndPoint(item.Address, 0));
                            tx.Client.SetSocketOption(SocketOptionLevel.IP, SocketOptionName.MulticastInterface, item.Address.GetAddressBytes());
                            tx.Client.SetSocketOption(SocketOptionLevel.IP, SocketOptionName.MulticastTimeToLive, 1);
                            senders.Add(tx);
                        }
                        catch (SocketException) { tx?.Close(); }
                        if (senders.Count >= 12) break;
                    }
                    if (senders.Count >= 12) break;
                }
                if (senders.Count == 0) throw new InvalidOperationException("Нет доступного LAN-интерфейса");
                _ = Listen(receive);
            }
            catch { Dispose(); throw; }
        }
        async Task Listen(Action<string> receive)
        {
            var socket = receiver;
            while (receiver != null)
            {
                UdpReceiveResult data;
                try { data = await socket.ReceiveAsync(); }
                catch (ObjectDisposedException) { return; }
                catch (SocketException) { return; }
                var now = clock.Elapsed.TotalSeconds;
                tokens = Math.Min(120, tokens + (now - previous) * 80);
                previous = now;
                if (tokens < 1 || data.Buffer.Length > 24576 || data.Buffer.Length < 10) continue;
                tokens--;
                if (receiver != null) receive(Encoding.UTF8.GetString(data.Buffer));
            }
        }
        public async Task Send(string wire)
        {
            if (receiver == null || wire == null || wire.Length > 24576 || queue.Count >= 32) return;
            var bytes = Encoding.UTF8.GetBytes(wire);
            if (bytes.Length > 24576) return;
            queue.Enqueue(bytes);
            if (sending) return;
            sending = true;
            try
            {
                while (queue.Count > 0 && receiver != null)
                {
                    var frame = queue.Dequeue();
                    foreach (var tx in senders.ToArray())
                    {
                        try { await tx.SendAsync(frame, frame.Length, new IPEndPoint(Group, Port)); }
                        catch (SocketException) { }
                        catch (ObjectDisposedException) { }
                    }
                }
            }
            finally { sending = false; }
        }
        public void Dispose()
        {
            var old = receiver; receiver = null; old?.Close();
            foreach (var tx in senders) tx.Close();
            senders.Clear(); queue.Clear();
        }
    }
}
