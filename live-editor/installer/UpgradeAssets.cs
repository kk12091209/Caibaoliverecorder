using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Runtime.Serialization;
using System.Runtime.Serialization.Json;
using System.Security.Cryptography;
using System.Text.RegularExpressions;
using Microsoft.Win32.SafeHandles;

// Embedded in Setup's temporary directory, never loaded from the old installation.
internal static class UpgradeAssets
{
    private const string Prefix = "程序组件/live-editor/dist/";
    private const string ManifestPath = "程序组件/release-manifest.json";
    private static readonly Regex HashedAsset = new Regex(@"^assets/[A-Za-z0-9_.-]+-[A-Za-z0-9_-]{8}\.(js|css|png|webp|svg|jpg|woff2?)\z");
    private const uint DirectoryAttribute=0x10, ReparseAttribute=0x400;
    private static readonly StringComparer Names = StringComparer.OrdinalIgnoreCase;

    private const string Engine = "程序组件/runtime/recorder/";
    // Pinned for old release receipts and verified before retiring any DLL.
    private const string HostName = "BililiveRecorder.Cli";
    private const string Server = "程序组件/live-editor/server/";
    private const string Worker = Server + "bili-capture-worker.js";
    private static readonly string[] RequiredCapture = {
        "程序组件/runtime/node/node.exe", "程序组件/live-editor/package.json", Server+"index.js",
        Worker, Server+"bili-capture-client.js", Server+"bili-capture-host.js",
        Server+"bili-capture-channel.js", Server+"bilibili-legacy-config.js"
    };
    private static readonly string[] LegacyCapture = new[] { HostName + ".exe", HostName + ".deps.json",
        HostName + ".dll", "BililiveRecorder.Core.dll", "BililiveRecorder.Flv.dll" }.Select(n=>Engine+n).ToArray();
    private static readonly HashSet<string> RetiredDlls = ReadRetiredDlls();

    // Only exact paths embedded in this installer are eligible. The previous
    // manifest proves ownership of a matching file, never permission to glob.
    private static HashSet<string> ReadRetiredDlls()
    {
        var files = new HashSet<string>(Names);
        foreach (var resource in new[] { "RetiredRecorderDlls", "RetiredRecorderRuntime" })
        using (var reader = new StreamReader(typeof(UpgradeAssets).Assembly.GetManifestResourceStream(resource)))
        {
            string name;
            while ((name = reader.ReadLine()) != null)
            {
                if (!Regex.IsMatch(name, @"^[A-Za-z0-9_-][A-Za-z0-9_.-]*\.dll\z") &&
                    name != HostName+".exe" && name != HostName+".deps.json" &&
                    name != HostName+".runtimeconfig.json" && name != "createdump.exe")
                    throw new InvalidDataException("Unexpected recorder file");
                files.Add(Engine + name);
            }
        }
        return files;
    }

    [DataContract] internal sealed class Entry
    {
        [DataMember(IsRequired=true)] public string path;
        [DataMember(IsRequired=true)] public long bytes;
        [DataMember(IsRequired=true)] public string sha256;
    }
    [DataContract] private sealed class Release
    {
        [DataMember(IsRequired=true)] public string architecture, componentDirectory;
        [DataMember(IsRequired=true)] public int layoutVersion;
        [DataMember(IsRequired=true)] public Entry[] files;
    }
    [DataContract] private sealed class Asset
    {
        [DataMember] public string file;
        [DataMember] public string[] css, assets;
    }
    [DataContract] private sealed class Captured
    {
        [DataMember(IsRequired=true)] public Entry entry;
        [DataMember(IsRequired=true)] public string identity;
    }
    private static T Decode<T>(byte[] data)
    {
        var settings = new DataContractJsonSerializerSettings { UseSimpleDictionaryFormat=true, MaxItemsInObjectGraph=100000 };
        int start = data.Length>=3 && data[0]==0xef && data[1]==0xbb && data[2]==0xbf ? 3 : 0;
        using (var stream = new MemoryStream(data,start,data.Length-start))
            return (T)new DataContractJsonSerializer(typeof(T),settings).ReadObject(stream);
    }
    internal static Dictionary<string,Entry> Entries(byte[] data)
    {
        var release=Decode<Release>(data);
        if (release.layoutVersion!=2 || release.architecture!="win-x64" || release.componentDirectory!="程序组件" || release.files.Length>10000)
            throw new InvalidDataException("Unknown release layout");
        var entries=new Dictionary<string,Entry>(Names);
        foreach (var row in release.files)
        {
            if (String.IsNullOrEmpty(row.path) || row.path.IndexOfAny(new[]{'\\',':','\0'})>=0 ||
                row.path.Split('/').Any(p=>p.Length==0 || p.EndsWith(".") || p.EndsWith(" ")) ||
                row.bytes<0 || !Regex.IsMatch(row.sha256,"^[a-fA-F0-9]{64}\\z")) throw new InvalidDataException("Invalid release entry");
            entries.Add(row.path,row);
        }
        if (!entries.ContainsKey(Prefix+"index.html") || !entries.ContainsKey(Prefix+"asset-manifest.json")) throw new InvalidDataException("Incomplete UI manifest");
        return entries;
    }
    internal static IEnumerable<Entry> KnownAssets(Dictionary<string,Entry> rows,byte[] data)
    {
        var names=new HashSet<string>(Names);
        foreach (var asset in Decode<Dictionary<string,Asset>>(data).Values)
        {
            names.Add(asset.file);
            names.UnionWith(asset.css ?? new string[0]);
            names.UnionWith(asset.assets ?? new string[0]);
        }
        foreach (var relative in names)
        {
            Entry entry;
            if (relative!=null && HashedAsset.IsMatch(relative) && rows.TryGetValue(Prefix+relative,out entry)) yield return entry;
        }
    }
    [StructLayout(LayoutKind.Sequential)] private struct FileIdentity
    {
        internal uint attributes, creationLow, creationHigh, accessLow, accessHigh, writeLow, writeHigh, volume, sizeHigh, sizeLow, links, idHigh, idLow;
    }
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, ExactSpelling=true, SetLastError=true)]
    private static extern SafeFileHandle CreateFileW(string name,uint access,uint share,IntPtr security,uint disposition,uint flags,IntPtr template);
    [DllImport("kernel32.dll",SetLastError=true)]
    private static extern bool GetFileInformationByHandle(SafeFileHandle file,out FileIdentity info);
    [DllImport("kernel32.dll",SetLastError=true)]
    private static extern bool SetFileInformationByHandle(SafeFileHandle file,int kind,ref byte disposition,uint size);

    private static FileIdentity Info(SafeFileHandle file)
    {
        FileIdentity info;
        if (file.IsInvalid || !GetFileInformationByHandle(file,out info)) throw new Win32Exception(Marshal.GetLastWin32Error());
        return info;
    }
    private static SafeFileHandle OpenFile(string path,bool deleting=false)
    {
        const uint read=0x80000000, delete=0x10000, openReparsePoint=0x00200000;
        var file=CreateFileW(path,read|(deleting?delete:0),deleting?0u:1u,IntPtr.Zero,3,openReparsePoint,IntPtr.Zero);
        try
        {
            var i=Info(file);
            if ((i.attributes&(DirectoryAttribute|ReparseAttribute))!=0 || i.links!=1 || (i.idHigh|i.idLow)==0) throw new IOException("Linked or unknown file");
            return file;
        }
        catch { file.Dispose(); throw; }
    }
    private static void PinParents(string directory,List<SafeFileHandle> pins)
    {
        var volume=Path.GetPathRoot(directory);
        if (volume.Length!=3 || volume[1]!=':') throw new IOException("Expected local drive");
        var path=volume;
        foreach (var name in directory.Substring(volume.Length).Split('\\'))
        {
            path=Path.Combine(path,name);
            // Open the directory itself and deny renames until the operation ends.
            var pin=CreateFileW(path,0x80,3,IntPtr.Zero,3,0x02200000,IntPtr.Zero);
            pins.Add(pin);
            if ((Info(pin).attributes&(DirectoryAttribute|ReparseAttribute))!=DirectoryAttribute) throw new IOException("Reparse point or non-directory in installation path");
        }
    }
    private static string Digest(Stream stream)
    {
        using (var hash=SHA256.Create()) return BitConverter.ToString(hash.ComputeHash(stream)).Replace("-","");
    }
    private static byte[] ReadJson(string path,string expectedHash=null)
    {
        using (var handle=OpenFile(path))
        using (var stream=new FileStream(handle,FileAccess.Read))
            return ReadJson(stream,expectedHash);
    }
    private static byte[] ReadJson(FileStream stream,string expectedHash)
    {
        if (stream.Length>2*1024*1024) throw new InvalidDataException("Metadata too large");
        if (expectedHash!=null && !Names.Equals(Digest(stream),expectedHash)) throw new InvalidDataException("Metadata changed");
        stream.Position=0;
        using (var result=new MemoryStream()) { stream.CopyTo(result); return result.ToArray(); }
    }
    private static string CheckAsset(string root,Entry entry,string captured=null)
    {
        if (!RetiredDlls.Contains(entry.path) &&
            (!entry.path.StartsWith(Prefix,StringComparison.Ordinal) || !HashedAsset.IsMatch(entry.path.Substring(Prefix.Length))))
            throw new InvalidDataException("Unexpected asset name");
        using (var file=OpenFile(Path.Combine(root,entry.path),captured!=null))
        using (var stream=new FileStream(file,FileAccess.Read))
        {
            if (stream.Length!=entry.bytes || !Names.Equals(Digest(stream),entry.sha256)) return null;
            var i=Info(file);
            string current=String.Join("-",new[]{i.volume,i.idHigh,i.idLow,i.creationHigh,i.creationLow,i.writeHigh,i.writeLow}.Select(n=>n.ToString("x8")));
            if (captured!=null)
            {
                if (captured!=current || i.links!=1) return null;
                // FILE_DISPOSITION_INFO removes exactly the object whose identity and digest were checked.
                byte delete=1;
                if (!SetFileInformationByHandle(file,4,ref delete,1)) throw new Win32Exception(Marshal.GetLastWin32Error());
            }
            return current;
        }
    }
    // Capture and apply pin the same directory when present. Its absence
    // is expected on clean installs and subsequent independent upgrades.
    private static bool PinLegacy(string root,List<SafeFileHandle> pins)
    {
        var directory=Path.GetFullPath(Path.Combine(root,"程序组件","runtime","recorder"));
        if (!Directory.Exists(directory)) return false;
        PinParents(directory,pins);
        return true;
    }
    private static void Capture(string root,string plan,bool legacy)
    {
        var old=Entries(ReadJson(Path.Combine(root,ManifestPath)));
        var vite=ReadJson(Path.Combine(root,Prefix+"asset-manifest.json"),old[Prefix+"asset-manifest.json"].sha256);
        var candidates=new List<Captured>();
        foreach (var entry in KnownAssets(old,vite).Concat(old.Values.Where(e => legacy && RetiredDlls.Contains(e.path))))
        {
            try
            {
                var identity=CheckAsset(root,entry);
                if (identity!=null) candidates.Add(new Captured{entry=entry,identity=identity});
            }
            catch (IOException) {} catch (Win32Exception) {}
        }
        using (var stream=new FileStream(plan,FileMode.CreateNew,FileAccess.Write,FileShare.None))
            new DataContractJsonSerializer(typeof(List<Captured>)).WriteObject(stream,candidates);
    }
    private static void Apply(string root,string plan,string planHash,string releaseHash,bool legacy,List<SafeFileHandle> pins)
    {
        // Keep the newly installed UI and its manifest stable during retirement.
        var reads=new List<FileStream>();
        try
        {
            var manifest=new FileStream(OpenFile(Path.Combine(root,ManifestPath)),FileAccess.Read);
            reads.Add(manifest);
            var next=Entries(ReadJson(manifest,releaseHash));
            foreach (var row in next.Values.Where(e=>e.path.StartsWith(Prefix,StringComparison.Ordinal)))
            {
                string relative=row.path.Substring(Prefix.Length);
                if (!HashedAsset.IsMatch(relative) && relative!="index.html" && relative!="asset-manifest.json")
                    throw new InvalidDataException("Unknown UI layout");
                var stream=new FileStream(OpenFile(Path.Combine(root,row.path)),FileAccess.Read);
                reads.Add(stream);
                if (stream.Length!=row.bytes || !Names.Equals(Digest(stream),row.sha256)) throw new InvalidDataException("Incomplete installed UI");
            }
            // Verify the new writer before retiring any prior asset, and
            // hold its files open until cleanup finishes. The same helper
            // also handles an authentic pre-migration upgrade/rollback.
            var required=next.ContainsKey(Worker) ? RequiredCapture : LegacyCapture;
            if (required==RequiredCapture)
            {
                PinParents(Path.Combine(root,"程序组件","runtime","node"),pins);
                PinParents(Path.Combine(root,"程序组件","live-editor","server"),pins);
            }
            else if (!legacy) throw new InvalidDataException("Legacy recorder missing");
            foreach (var name in required)
            {
                var row=next[name];
                var stream=new FileStream(OpenFile(Path.Combine(root,row.path)),FileAccess.Read);
                reads.Add(stream);
                if (stream.Length!=row.bytes || !Names.Equals(Digest(stream),row.sha256))
                    throw new InvalidDataException("Incomplete installed recorder");
            }
            int removedFiles=0;
            long removedBytes=0;
            foreach (var item in Decode<List<Captured>>(ReadJson(plan,planHash)))
            {
                if (!legacy && RetiredDlls.Contains(item.entry.path)) continue;
                if (next.ContainsKey(item.entry.path) || String.IsNullOrEmpty(item.identity)) continue;
                try
                {
                    if (CheckAsset(root,item.entry,item.identity)!=null) { removedFiles++; removedBytes+=item.entry.bytes; }
                }
                catch (IOException) {} catch (Win32Exception) {}
            }
            Console.WriteLine("Retired package files: {0} files, {1} bytes",removedFiles,removedBytes);
        }
        finally { foreach (var stream in reads) stream.Dispose(); }
    }
    // The initial digest is compiled into the installer. Do not take paths
    // from an unauthenticated file, or follow junctions in an old installation.
    private static void VerifyRelease(string root, string expected)
    {
        var rows=Entries(ReadJson(Path.Combine(root,ManifestPath),expected));
        var required=rows.ContainsKey(Worker) ? RequiredCapture : LegacyCapture;
        if (!rows.ContainsKey("录播机.exe") || !required.All(rows.ContainsKey))
            throw new InvalidDataException("Incomplete recorder manifest");
        var pins=new List<SafeFileHandle>();
        var checkedParents=new HashSet<string>(Names);
        try
        {
            foreach (var row in rows.Values)
            {
                var file=Path.GetFullPath(Path.Combine(root,row.path));
                if (!file.StartsWith(root.TrimEnd('\\')+"\\",StringComparison.OrdinalIgnoreCase))
                    throw new InvalidDataException("Unsafe component name");
                var parent=Path.GetDirectoryName(file);
                if (checkedParents.Add(parent)) PinParents(parent,pins);
                using (var stream=new FileStream(OpenFile(file),FileAccess.Read))
                    if (stream.Length!=row.bytes || !Names.Equals(Digest(stream),row.sha256))
                        throw new InvalidDataException("Component changed: "+row.path);
            }
        }
        finally { foreach (var pin in pins) pin.Dispose(); }
    }

    // Inno's uninstall rollback can leave *replaced* files at the new
    // version. Keep verified copies of just the old files this update writes.
    private static void DeltaFiles(string root,string expected,string nextHash,bool restore)
    {
        var dir=Path.GetDirectoryName(typeof(UpgradeAssets).Assembly.Location);
        var manifest=Path.Combine(root,ManifestPath);
        var saved=Path.Combine(dir,"old-release.json");
        var bytes=ReadJson(restore?saved:manifest,expected);
        if (!restore) using (var f=new FileStream(saved,FileMode.CreateNew)) f.Write(bytes,0,bytes.Length);
        var rows=Entries(bytes);
        var next=Entries(ReadJson(Path.Combine(dir,"next-release.json"),nextHash));
        if (!restore)
        {
            // No unowned file can be silently overwritten by a newly added component.
            foreach (var row in next.Values.Where(e=>!rows.ContainsKey(e.path)))
            {
                var destination=Path.GetFullPath(Path.Combine(root,row.path));
                if (!destination.StartsWith(root.TrimEnd('\\')+"\\",StringComparison.OrdinalIgnoreCase) ||
                    File.Exists(destination) || Directory.Exists(destination))
                    throw new IOException("Unexpected existing destination");
                var parent=Path.GetDirectoryName(destination);
                while (!Directory.Exists(parent)) parent=Path.GetDirectoryName(parent);
                var check=new List<SafeFileHandle>();
                try { PinParents(parent,check); }
                finally { foreach (var handle in check) handle.Dispose(); }
            }
        }
        rows.Add(ManifestPath,new Entry{path=ManifestPath,bytes=bytes.Length,sha256=expected});
        next.Add(ManifestPath,new Entry{path=ManifestPath,sha256=nextHash});
        var pins=new List<SafeFileHandle>();
        try
        {
            var parents=new HashSet<string>(Names);
            int id=0, failures=0;
            foreach (var row in rows.Values.OrderBy(e=>e.path,StringComparer.Ordinal))
            {
                Entry replacement;
                if (!next.TryGetValue(row.path,out replacement)) continue;
                if (row.path!="录播机.exe" && row.path!="程序组件/LICENSE" && row.path!=ManifestPath &&
                    Names.Equals(replacement.sha256,row.sha256)) continue;
                var source=Path.GetFullPath(Path.Combine(root,row.path));
                if (!source.StartsWith(root.TrimEnd('\\')+"\\",StringComparison.OrdinalIgnoreCase))
                    throw new InvalidDataException("Unsafe restore path");
                var parent=Path.GetDirectoryName(source);
                if (parents.Add(parent)) PinParents(parent,pins);
                var backup=row.path==ManifestPath?saved:Path.Combine(dir,"old-"+(++id)+".bin");
                if (!restore)
                {
                    if (row.path==ManifestPath) continue;
                    using (var input=new FileStream(OpenFile(source),FileAccess.Read))
                    using (var copy=new FileStream(backup,FileMode.CreateNew,FileAccess.ReadWrite,FileShare.None))
                    {
                        input.CopyTo(copy);
                        copy.Position=0;
                        if (!Names.Equals(Digest(copy),row.sha256)) throw new InvalidDataException("Old file changed");
                    }
                    continue;
                }
                try
                {
                    bool exists=File.Exists(source);
                    if (exists)
                    {
                        string hash;
                        using (var file=new FileStream(OpenFile(source),FileAccess.Read)) hash=Digest(file);
                        if (Names.Equals(hash,row.sha256)) continue;
                        if (!Names.Equals(hash,replacement.sha256)) throw new IOException("File changed externally");
                    }
                    // Cross-volume installs require a fresh file beside the destination.
                    var temp=source+"."+Guid.NewGuid().ToString("N")+".restore";
                    using (var input=new FileStream(OpenFile(backup),FileAccess.Read))
                    using (var copy=new FileStream(temp,FileMode.CreateNew,FileAccess.ReadWrite,FileShare.None))
                    {
                        input.CopyTo(copy);
                        copy.Position=0;
                        if (!Names.Equals(Digest(copy),row.sha256)) throw new IOException("Invalid recovery file");
                    }
                    if (exists) File.Replace(temp,source,null);
                    else File.Move(temp,source);
                }
                catch (Exception e) { failures++; Console.Error.WriteLine("Restore failed: "+e.Message); }
            }
            if (failures!=0) throw new IOException("Delta recovery incomplete");
        }
        finally { foreach (var pin in pins) pin.Dispose(); }
    }

    [DataContract] private sealed class Edit
    {
        [DataMember(IsRequired=true)] public long offset;
        [DataMember(IsRequired=true)] public string data;
    }
    [DataContract] private sealed class Component
    {
        [DataMember(IsRequired=true)] public string name, sha256;
        [DataMember(IsRequired=true)] public long bytes;
        [DataMember(IsRequired=true)] public Edit[] edits;
    }
    // Reconstruct in private setup scratch only. Inno checks the final SHA
    // again when copying and retains ownership of rollback and uninstall.
    private static void PrepareBlocks(string root, List<SafeFileHandle> pins)
    {
        var assembly=typeof(UpgradeAssets).Assembly;
        using (var data=assembly.GetManifestResourceStream("DeltaBlocks"))
        {
            if (data==null) return;
            var folder=Path.Combine(root,"程序组件","runtime","ffmpeg");
            PinParents(folder,pins);
            var blocks=(Component[])new DataContractJsonSerializer(typeof(Component[])).ReadObject(data);
            foreach (var patch in blocks)
            {
                if (!Regex.IsMatch(patch.name,@"^[a-zA-Z0-9_.-]+\.(dll|exe)\z") ||
                    !Regex.IsMatch(patch.sha256,@"^[a-f0-9]{64}\z") || patch.edits.Length>16)
                    throw new InvalidDataException("Invalid component");
                var dest=Path.Combine(Path.GetDirectoryName(assembly.Location),"delta-"+patch.sha256+".bin");
                using (var input=new FileStream(OpenFile(Path.Combine(folder,patch.name)),FileAccess.Read))
                using (var output=new FileStream(dest,FileMode.CreateNew,FileAccess.ReadWrite,FileShare.None))
                {
                    if (input.Length!=patch.bytes) throw new InvalidDataException();
                    input.CopyTo(output);
                    foreach (var edit in patch.edits)
                    {
                        var bytes=Convert.FromBase64String(edit.data);
                        if (bytes.Length>4096 || edit.offset<0 || edit.offset>patch.bytes-bytes.Length)
                            throw new InvalidDataException();
                        output.Position=edit.offset;
                        output.Write(bytes,0,bytes.Length);
                    }
                    output.Position=0;
                    if (!Names.Equals(Digest(output),patch.sha256))
                        throw new InvalidDataException("Delta component mismatch");
                }
            }
        }
    }

    private static int Main(string[] args)
    {
        var pins=new List<SafeFileHandle>();
        try
        {
            if (args.Length<3) return 2;
            string root=Path.GetFullPath(args[1]);
            PinParents(Path.GetFullPath(Path.Combine(root,Prefix,"assets")),pins);
            if (args[0]=="prepare" && args.Length==5)
            {
                VerifyRelease(root,args[3]);
                PrepareBlocks(root,pins);
                DeltaFiles(root,args[3],args[4],false);
            }
            else if (args[0]=="restore" && args.Length==5)
            {
                DeltaFiles(root,args[3],args[4],true);
                VerifyRelease(root,args[3]);
                Console.WriteLine("DELTA_BASE_RESTORED");
            }
            else if (args[0]=="verify" && args.Length==4) VerifyRelease(root,args[3]);
            else if (args[0]=="capture" && args.Length==3) Capture(root,args[2],PinLegacy(root,pins));
            else if (args[0]=="apply" && args.Length==5) Apply(root,args[2],args[3],args[4],PinLegacy(root,pins),pins);
            else return 2;
            return 0;
        }
        catch (Exception error) { Console.Error.WriteLine(error.Message); return 1; }
        finally { foreach (var pin in pins) pin.Dispose(); }
    }
}
