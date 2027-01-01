using System;
using System.Diagnostics;
using System.IO;
using System.Text;

// Harness Bench agent launcher for DeepSeek Harness (dsh).
// Accepts exactly: dsh --baseurl <url> --key <key> prompt "<full prompt>"
// Forwards the arguments through environment variables + a UTF-8 prompt file
// so quotes/newlines in the prompt survive intact, then runs hb-dsh.mjs with
// the DeepSeek Harness Electron runtime as Node.
class DshBenchLauncher
{
    const string Electron = @"D:\新建文件夹\DeepSeek Harness.exe";
    const string Wrapper = @"D:\dsh-bench\src\hb-dsh.mjs";

    static string Quote(string s)
    {
        return "\"" + s.Replace("\"", "\\\"") + "\"";
    }

    static int Main(string[] args)
    {
        string baseurl = null, key = null, prompt = null;
        for (int i = 0; i < args.Length; i++)
        {
            if (args[i] == "--baseurl" && i + 1 < args.Length) baseurl = args[++i];
            else if (args[i] == "--key" && i + 1 < args.Length) key = args[++i];
            else if (args[i] == "prompt" && i + 1 < args.Length) prompt = args[++i];
        }
        if (string.IsNullOrEmpty(baseurl) || string.IsNullOrEmpty(key) || prompt == null)
        {
            Console.Error.WriteLine("usage: dsh --baseurl <url> --key <key> prompt <text>");
            return 2;
        }

        string runDir = Path.Combine(Path.GetTempPath(),
            "hb_dsh_launch_" + Process.GetCurrentProcess().Id + "_" + Guid.NewGuid().ToString("N").Substring(0, 8));
        Directory.CreateDirectory(runDir);
        string promptFile = Path.Combine(runDir, "prompt.txt");
        File.WriteAllText(promptFile, prompt, new UTF8Encoding(false));

        try
        {
            ProcessStartInfo psi = new ProcessStartInfo();
            psi.FileName = Electron;
            psi.Arguments = "--expose-internals " + Quote(Wrapper);
            psi.UseShellExecute = false;
            psi.WorkingDirectory = Environment.CurrentDirectory;
            psi.EnvironmentVariables["ELECTRON_RUN_AS_NODE"] = "1";
            psi.EnvironmentVariables["HB_BASEURL"] = baseurl;
            psi.EnvironmentVariables["HB_KEY"] = key;
            psi.EnvironmentVariables["HB_PROMPT_FILE"] = promptFile;

            using (Process p = Process.Start(psi))
            {
                p.WaitForExit();
                return p.ExitCode;
            }
        }
        finally
        {
            try { Directory.Delete(runDir, true); } catch { }
        }
    }
}