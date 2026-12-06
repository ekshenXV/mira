#if COMPACT
using System;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Net.Http;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;

namespace MeshTalk
{
    internal sealed class PortableUpdate
    {
        const int PackageLimit = 999999;
        const int ManifestLimit = 4096;
        const string Prefix = ".meshtalk-update-";
        static readonly string Executable = typeof(PortableUpdate).Assembly.Location;
        static readonly string PublicKey = Resource("MeshTalk.UpdateKey");
        static readonly Version Installed = FileVersion(Executable);
        // Release files on GitHub answer with a redirect to its download host. Redirects never go
        // from HTTPS to HTTP, and every manifest and package is checked against the signing key.
        static readonly HttpClient Http = new HttpClient(new HttpClientHandler
        {
            AllowAutoRedirect = true,
            MaxAutomaticRedirections = 5,
            UseCookies = false
        });
        Release available;
        bool applying;

        sealed class Envelope
        {
            public string payload { get; set; }
            public string signature { get; set; }
        }

        sealed class Metadata
        {
            public string version { get; set; }
            public int size { get; set; }
            public string sha256 { get; set; }
        }

        sealed class Release
        {
            public Version Version;
            public Metadata Info;
            public byte[] Manifest;
            public Uri Feed;
            public string FileName => "Mira-" + Version + "-win-x64-portable.exe";
        }

        internal async Task<string> Check()
        {
            if (applying) return available?.Version.ToString();
            var feed = Feed();
            var manifest = await Download(new Uri(feed, "latest.json"), ManifestLimit, 5);
            var release = Verify(manifest);
            release.Feed = feed;
            if (!applying && (available == null || release.Version >= available.Version))
                available = release.Version > Installed ? release : null;
            return available?.Version.ToString();
        }

        internal async Task Start()
        {
            if (applying || available == null) throw new InvalidOperationException();
            applying = true;
            string stage = null;
            bool handoff = false;
            try
            {
                var release = available;
                var package = await Download(new Uri(release.Feed, release.FileName), release.Info.size, 25);
                VerifyPackage(release, package);
                var token = Guid.NewGuid().ToString("N");
                stage = Stage(Executable, token);
                Directory.CreateDirectory(stage);
                var binary = Path.Combine(stage, "package.exe");
                File.WriteAllBytes(binary, package);
                if (FileVersion(binary) != release.Version) throw new InvalidDataException();
                File.WriteAllBytes(Path.Combine(stage, "latest.json"), release.Manifest);
                var worker = Path.Combine(stage, "worker.exe");
                File.Copy(Executable, worker);
                using (var ready = new EventWaitHandle(false, EventResetMode.ManualReset, Prefix + token))
                using (var current = Process.GetCurrentProcess())
                using (var process = Launch(worker, "--apply-update " + current.Id + " \"" + Executable + "\" " + token))
                {
                    if (!await Task.Run(() => ready.WaitOne(5000))) throw new IOException("Update worker did not start.");
                    handoff = true;
                }
            }
            finally
            {
                if (!handoff)
                {
                    applying = false;
                    if (stage != null) Clean(stage);
                }
            }
        }

        internal static bool HandleArguments(string[] args)
        {
            if (args.Length == 4 && args[0] == "--apply-update")
            {
                Apply(args);
                return true;
            }
            if (args.Length == 2 && args[0] == "--finish-update" && Guid.TryParseExact(args[1], "N", out _))
            {
                var stage = Stage(Executable, args[1]);
                Task.Run(() =>
                {
                    for (int attempt = 0; attempt < 20 && !Clean(stage); attempt++) Thread.Sleep(150);
                });
            }
            return false;
        }

        static void Apply(string[] args)
        {
            string target = null, backup = null;
            bool oldExited = false, replaced = false;
            try
            {
                if (!int.TryParse(args[1], out var pid) || !Guid.TryParseExact(args[3], "N", out _)) return;
                target = Path.GetFullPath(args[2]);
                var stage = Stage(target, args[3]);
                if (!SamePath(Executable, Path.Combine(stage, "worker.exe"))) return;
                var manifest = Path.Combine(stage, "latest.json");
                if (new FileInfo(manifest).Length > ManifestLimit) return;
                var release = Verify(File.ReadAllBytes(manifest));
                if (release.Version <= Installed) return;
                var package = Path.Combine(stage, "package.exe");
                if (new FileInfo(package).Length != release.Info.size) return;
                VerifyPackage(release, File.ReadAllBytes(package));
                if (FileVersion(package) != release.Version) return;
                backup = Path.Combine(stage, "previous.exe");
                using (var parent = Process.GetProcessById(pid))
                using (var ready = EventWaitHandle.OpenExisting(Prefix + args[3]))
                {
                    if (!SamePath(parent.MainModule.FileName, target)) return;
                    ready.Set();
                    if (!parent.WaitForExit(30000)) return;
                    oldExited = true;
                }
                if (FileVersion(target) < release.Version)
                {
                    File.Replace(package, target, backup, true);
                    replaced = true;
                }
                using (var next = Launch(target, "--finish-update " + args[3])) { }
            }
            catch
            {
                if (!oldExited) return;
                try
                {
                    if (backup != null && File.Exists(backup))
                    {
                        if (!File.Exists(target)) File.Move(backup, target);
                        else if (replaced) File.Replace(backup, target, null, true);
                    }
                    MessageBox.Show("Не удалось заменить portable-файл. Mira откроет прежнюю версию.", "Mira");
                    using (var previous = Launch(target, "--finish-update " + args[3])) { }
                }
                catch { MessageBox.Show("Откройте Mira вручную. Резервный файл обновления находится в " + Path.GetDirectoryName(backup), "Mira"); }
            }
        }

        static bool Clean(string stage)
        {
            try
            {
                if (!Directory.Exists(stage)) return true;
                if ((File.GetAttributes(stage) & FileAttributes.ReparsePoint) != 0) return true;
                foreach (var name in new[] { "worker.exe", "package.exe", "previous.exe", "latest.json" })
                    File.Delete(Path.Combine(stage, name));
                Directory.Delete(stage);
                return true;
            }
            catch (IOException) { return false; }
            catch (UnauthorizedAccessException) { return false; }
        }

        static string Stage(string executable, string token) =>
            Path.Combine(Path.GetDirectoryName(executable), Prefix + token);

        static bool SamePath(string a, string b) => string.Equals(a, b, StringComparison.OrdinalIgnoreCase);

        static Process Launch(string exe, string arguments) => Process.Start(new ProcessStartInfo(exe, arguments)
        {
            UseShellExecute = false,
            WorkingDirectory = Path.GetDirectoryName(exe)
        }) ?? throw new IOException("MeshTalk could not start.");

        static Version FileVersion(string file)
        {
            var version = FileVersionInfo.GetVersionInfo(file);
            return new Version(version.FileMajorPart, version.FileMinorPart, version.FileBuildPart);
        }

        static string Resource(string name)
        {
            using (var reader = new StreamReader(typeof(PortableUpdate).Assembly.GetManifestResourceStream(name)))
                return reader.ReadToEnd().Trim();
        }

        static Uri Feed()
        {
            var configured = Environment.GetEnvironmentVariable("MESHTALK_UPDATE_FEED");
            if (string.IsNullOrWhiteSpace(configured)) configured = Resource("MeshTalk.UpdateFeed");
            var feed = new Uri(configured.TrimEnd('/') + "/");
            if ((feed.Scheme != Uri.UriSchemeHttps && !(feed.IsLoopback && feed.Scheme == Uri.UriSchemeHttp)) ||
                feed.UserInfo.Length != 0 || feed.Query.Length != 0 || feed.Fragment.Length != 0)
                throw new InvalidDataException();
            return feed;
        }

        static async Task<byte[]> Download(Uri uri, int limit, int seconds)
        {
            using (var cancellation = new CancellationTokenSource(TimeSpan.FromSeconds(seconds)))
            using (var request = new HttpRequestMessage(HttpMethod.Get, uri))
            {
                request.Headers.CacheControl = new System.Net.Http.Headers.CacheControlHeaderValue { NoCache = true };
                using (var response = await Http.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, cancellation.Token))
                {
                    if (response.StatusCode != HttpStatusCode.OK || response.Content.Headers.ContentLength > limit)
                        throw new IOException("Release download unavailable.");
                    using (var stream = await response.Content.ReadAsStreamAsync())
                    using (cancellation.Token.Register(() => stream.Dispose()))
                    using (var data = new MemoryStream())
                    {
                        var buffer = new byte[8192];
                        int size;
                        while ((size = await stream.ReadAsync(buffer, 0, buffer.Length, cancellation.Token)) > 0)
                        {
                            if (data.Length + size > limit) throw new InvalidDataException();
                            data.Write(buffer, 0, size);
                        }
                        return data.ToArray();
                    }
                }
            }
        }

        static Release Verify(byte[] manifest)
        {
            var json = new JavaScriptSerializer { MaxJsonLength = ManifestLimit, RecursionLimit = 6 };
            var signed = json.Deserialize<Envelope>(Encoding.UTF8.GetString(manifest));
            var payload = Convert.FromBase64String(signed.payload);
            using (var rsa = new RSACryptoServiceProvider(new CspParameters(24)) { PersistKeyInCsp = false })
            {
                rsa.FromXmlString(PublicKey);
                if (!rsa.VerifyData(payload, "SHA256", Convert.FromBase64String(signed.signature)))
                    throw new CryptographicException("Invalid update signature.");
            }
            var info = json.Deserialize<Metadata>(Encoding.UTF8.GetString(payload));
            if (info.version == null || !Regex.IsMatch(info.version, @"\A\d{1,5}\.\d{1,5}\.\d{1,5}\z") ||
                info.size <= 0 || info.size > PackageLimit || info.sha256 == null ||
                !Regex.IsMatch(info.sha256, @"\A[0-9a-f]{64}\z"))
                throw new InvalidDataException();
            return new Release { Version = Version.Parse(info.version), Info = info, Manifest = manifest };
        }

        static void VerifyPackage(Release release, byte[] package)
        {
            using (var sha = SHA256.Create())
                if (package.Length != release.Info.size ||
                    !string.Equals(BitConverter.ToString(sha.ComputeHash(package)).Replace("-", ""),
                        release.Info.sha256, StringComparison.OrdinalIgnoreCase))
                    throw new CryptographicException("The update does not match the signed release.");
        }
    }
}
#endif
