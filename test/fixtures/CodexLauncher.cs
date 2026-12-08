using System;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Text;
using System.Threading.Tasks;

internal static class CodexLauncher
{
    private static string Quote(string value)
    {
        var arg = new StringBuilder("\"");
        int slashes = 0;
        foreach (char ch in value)
        {
            if (ch == '\\') { slashes++; continue; }
            arg.Append('\\', ch == '"' ? slashes * 2 + 1 : slashes);
            arg.Append(ch);
            slashes = 0;
        }
        return arg.Append('\\', slashes * 2).Append('"').ToString();
    }

    public static int Main(string[] args)
    {
        var info = new ProcessStartInfo
        {
            FileName = Environment.GetEnvironmentVariable("TEST_CODEX_NODE"),
            Arguments = String.Join(" ", new[] { Environment.GetEnvironmentVariable("TEST_CODEX_SCRIPT") }.Concat(args).Select(Quote)),
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true
        };
        using (var child = Process.Start(info))
        {
            Task.Factory.StartNew(() => {
                try { Pump(Console.OpenStandardInput(), child.StandardInput.BaseStream); }
                catch (IOException) { }
                finally { child.StandardInput.Close(); }
            });
            var stdout = Task.Factory.StartNew(() => Pump(child.StandardOutput.BaseStream, Console.OpenStandardOutput()));
            var stderr = Task.Factory.StartNew(() => Pump(child.StandardError.BaseStream, Console.OpenStandardError()));
            child.WaitForExit();
            Task.WaitAll(stdout, stderr);
            return child.ExitCode;
        }
    }

    private static void Pump(Stream input, Stream output)
    {
        var buffer = new byte[4096];
        int count;
        while ((count = input.Read(buffer, 0, buffer.Length)) > 0)
        {
            output.Write(buffer, 0, count);
            output.Flush();
        }
    }
}
