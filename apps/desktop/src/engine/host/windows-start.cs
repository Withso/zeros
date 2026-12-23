// Starts this installation's Node without a console window, and ends. A logon task that runs a console program shows a
// window until that program ends, and whoever closes it stops the start. Built with /target:winexe, so it has none itself.
using System;
using System.Diagnostics;
using System.IO;

internal static class Start {
    // The rest of the command line exactly as the task wrote it, already quoted.
    static string Rest(string line) {
        line = line.TrimStart();
        int end = line.StartsWith("\"") ? line.IndexOf('"', 1) + 1 : line.IndexOf(' ');
        return end <= 0 ? "" : line.Substring(end).TrimStart();
    }

    static int Main() {
        // Only the Node beside it: this is no way to start anything else unseen.
        string folder = AppDomain.CurrentDomain.BaseDirectory, node = Path.Combine(folder, "node.exe"), rest = Rest(Environment.CommandLine);
        if (rest.Length == 0) return 2;
        try {
            using (Process started = Process.Start(new ProcessStartInfo(node, rest) { UseShellExecute = false, CreateNoWindow = true }))
                return started == null ? 1 : 0;
        } catch (Exception) { return 1; }
    }
}
