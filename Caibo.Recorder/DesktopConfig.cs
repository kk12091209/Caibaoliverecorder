using System;
using System.IO;
using System.Text;
using BililiveRecorder.Core.Config;
using Newtonsoft.Json.Linq;

namespace BililiveRecorder.Cli
{
    // The JS adapter owns file identity, backup and replacement. This helper
    // only translates old formats, using exactly the standalone core's mapper.
    internal static class DesktopConfig
    {
        private const int MaxBytes = 8 * 1024 * 1024;

        internal static int ConvertStandardInput()
        {
            try
            {
                if (!Console.IsInputRedirected || !Console.IsOutputRedirected) return 2;
                using var input = Console.OpenStandardInput();
                using var data = new MemoryStream();
                var buffer = new byte[16384];
                int read;
                while ((read = input.Read(buffer, 0, buffer.Length)) != 0)
                {
                    if (data.Length + read > MaxBytes) return 2;
                    data.Write(buffer, 0, read);
                }

                var utf8 = new UTF8Encoding(false, true);
                var text = utf8.GetString(data.GetBuffer(), 0, (int)data.Length).TrimStart('\uFEFF');
                var document = JObject.Parse(text, new JsonLoadSettings
                {
                    DuplicatePropertyNameHandling = DuplicatePropertyNameHandling.Error,
                });
                if (document["version"]?.Type != JTokenType.Integer ||
                    (int?)document["version"] is not (1 or 2)) return 2;
                var config = ConfigParser.LoadJson(text);
                if (config == null) return 2;
                // The desktop applies credentials at runtime and binds local
                // callbacks itself. Do not reactivate a saved external endpoint.
                config.Global.HasCookie = false;
                config.Global.HasWebHookUrls = false;
                config.Global.HasWebHookUrlsV2 = false;
                var result = ConfigParser.SaveJson(config);
                if (result == null) return 2;
                var bytes = utf8.GetBytes(result);
                if (bytes.Length > MaxBytes) return 2;
                using var output = Console.OpenStandardOutput();
                output.Write(bytes, 0, bytes.Length);
                return 0;
            }
            catch (Exception)
            {
                // Parser errors can include original text. Never forward them.
                return 2;
            }
        }
    }
}
