using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Linq;

namespace MeshTalk
{
    internal sealed class Resources
    {
        readonly Stopwatch clock = Stopwatch.StartNew();
        Dictionary<int, double> previous = new Dictionary<int, double>();
        double previousAt;
        internal object Sample(IEnumerable<int> ids)
        {
            long bytes = 0;
            double busy = 0;
            var current = new Dictionary<int, double>();
            foreach (int id in ids.Distinct())
            {
                try
                {
                    using (var p = Process.GetProcessById(id))
                    {
                        var seconds = p.TotalProcessorTime.TotalSeconds;
                        bytes += p.WorkingSet64;
                        current[id] = seconds;
                        if (previous.TryGetValue(id, out var old)) busy += Math.Max(0, seconds - old);
                    }
                }
                catch (ArgumentException) { }
                catch (InvalidOperationException) { }
                catch (System.ComponentModel.Win32Exception) { }
            }
            double now = clock.Elapsed.TotalSeconds;
            double? percent = previous.Count > 0 && now > previousAt
                ? (double?)Math.Round(100 * busy / (now - previousAt) / Environment.ProcessorCount, 1)
                : null;
            previous = current; previousAt = now;
            return new { mib = Math.Round(bytes / 1048576d), cpu = percent };
        }
    }
}
