#if COMPACT
using System;
using System.Collections.Generic;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Reflection;
using System.Security.Cryptography;

namespace MeshTalk
{
    internal static class CompactClient
    {
        internal static string AssetDirectory { get; private set; }

        // Called under the existing per-profile mutex, before the UI references the WebView2 SDK.
        internal static void Prepare(string profile)
        {
            var libraries = new Dictionary<string, Assembly>(StringComparer.Ordinal);
            AppDomain.CurrentDomain.AssemblyResolve += (_, args) =>
                libraries.TryGetValue(args.Name, out var assembly) ? assembly : null;
            using (var payload = typeof(CompactClient).Assembly.GetManifestResourceStream("MeshTalk.Client.zip"))
            using (var sha = SHA256.Create())
            {
                string version = BitConverter.ToString(sha.ComputeHash(payload)).Replace("-", "");
                AssetDirectory = Path.Combine(profile, "Client", version);
                payload.Position = 0;
                using (var zip = new ZipArchive(payload, ZipArchiveMode.Read))
                {
                    foreach (var entry in zip.Entries)
                    using (var input = entry.Open())
                    using (var buffer = new MemoryStream())
                    {
                        input.CopyTo(buffer);
                        byte[] bytes = buffer.ToArray();
                        if (entry.FullName == "Microsoft.Web.WebView2.Core.dll" ||
                            entry.FullName == "Microsoft.Web.WebView2.WinForms.dll")
                        {
                            var assembly = Assembly.Load(bytes);
                            libraries.Add(assembly.FullName, assembly);
                        }
                        else
                        {
                            WriteAsset(Path.Combine(AssetDirectory, entry.FullName), bytes, sha);
                        }
                    }
                }
            }
        }

        static void WriteAsset(string path, byte[] bytes, SHA256 sha)
        {
            if (File.Exists(path))
            {
                using (var existing = File.OpenRead(path))
                    if (existing.Length == bytes.Length && sha.ComputeHash(existing).SequenceEqual(sha.ComputeHash(bytes)))
                        return;
            }
            Directory.CreateDirectory(Path.GetDirectoryName(path));
            string temp = path + "." + Guid.NewGuid().ToString("N") + ".tmp";
            try
            {
                File.WriteAllBytes(temp, bytes);
                if (File.Exists(path)) File.Replace(temp, path, null);
                else File.Move(temp, path);
            }
            finally { if (File.Exists(temp)) File.Delete(temp); }
        }
    }
}
#endif
