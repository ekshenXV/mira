using System;
using System.IO;
using System.Security.Cryptography;
using System.Text;

namespace MeshTalk
{
    internal sealed class Vault
    {
        internal readonly string Folder;
        internal Vault()
        {
            var custom = Environment.GetEnvironmentVariable("MESHTALK_DATA_DIR");
            Folder = string.IsNullOrEmpty(custom)
                ? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "MeshTalk")
                : Path.GetFullPath(custom);
            Directory.CreateDirectory(Folder);
        }
        internal string Read(string name)
        {
            var file = Path.Combine(Folder, name);
            if (!File.Exists(file)) return "";
            return Encoding.UTF8.GetString(ProtectedData.Unprotect(File.ReadAllBytes(file), null, DataProtectionScope.CurrentUser));
        }
        internal void Write(string name, string value)
        {
            var path = Path.Combine(Folder, name);
            var temp = path + "." + Guid.NewGuid().ToString("N") + ".tmp";
            try
            {
                File.WriteAllBytes(temp, ProtectedData.Protect(Encoding.UTF8.GetBytes(value), null, DataProtectionScope.CurrentUser));
                if (File.Exists(path)) File.Replace(temp, path, null);
                else File.Move(temp, path);
            }
            finally { if (File.Exists(temp)) File.Delete(temp); }
        }
        internal string Identity()
        {
            var value = Read("identity.dpapi");
            if (value.Length > 0) return value;
            var data = new byte[32];
            using (var rng = RandomNumberGenerator.Create()) rng.GetBytes(data);
            value = Convert.ToBase64String(data).TrimEnd('=').Replace('+', '-').Replace('/', '_');
            Write("identity.dpapi", value);
            return value;
        }
    }
}
