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
    private static readonly HashSet<string> RetiredDlls = ReadRetiredDlls();

    // Only exact paths embedded in this installer are eligible. The previous
    // manifest proves ownership of a matching file, never permission to glob.
    private static HashSet<string> ReadRetiredDlls()
    {
        var files = new HashSet<string>(Names);
        using (var reader = new StreamReader(typeof(UpgradeAssets).Assembly.GetManifestResourceStream("RetiredRecorderDlls")))
        {
            string name;
            while ((name = reader.ReadLine()) != null)
            {
                if (!Regex.IsMatch(name, @"^[A-Za-z0-9_-][A-Za-z0-9_.-]*\.dll\z"))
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
    private static void Capture(string root,string plan)
    {
        var old=Entries(ReadJson(Path.Combine(root,ManifestPath)));
        var vite=ReadJson(Path.Combine(root,Prefix+"asset-manifest.json"),old[Prefix+"asset-manifest.json"].sha256);
        var candidates=new List<Captured>();
        foreach (var entry in KnownAssets(old,vite).Concat(old.Values.Where(e => RetiredDlls.Contains(e.path))))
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
    private static void Apply(string root,string plan,string planHash,string releaseHash)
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
            // Do not retire dependencies until the new executable, its dependency
            // graph and the managed assemblies match the embedded release manifest.
            foreach (var name in new[] { "BililiveRecorder.Cli.exe", "BililiveRecorder.Cli.deps.json",
                "BililiveRecorder.Cli.dll", "BililiveRecorder.Core.dll", "BililiveRecorder.Flv.dll" })
            {
                var row=next[Engine+name];
                var stream=new FileStream(OpenFile(Path.Combine(root,row.path)),FileAccess.Read);
                reads.Add(stream);
                if (stream.Length!=row.bytes || !Names.Equals(Digest(stream),row.sha256))
                    throw new InvalidDataException("Incomplete installed recorder");
            }
            int removedFiles=0;
            long removedBytes=0;
            foreach (var item in Decode<List<Captured>>(ReadJson(plan,planHash)))
            {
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
    private static int Main(string[] args)
    {
        var pins=new List<SafeFileHandle>();
        try
        {
            if (args.Length<3) return 2;
            string root=Path.GetFullPath(args[1]);
            PinParents(Path.GetFullPath(Path.Combine(root,Prefix,"assets")),pins);
            PinParents(Path.GetFullPath(Path.Combine(root,"程序组件","runtime","recorder")),pins);
            if (args[0]=="capture" && args.Length==3) Capture(root,args[2]);
            else if (args[0]=="apply" && args.Length==5) Apply(root,args[2],args[3],args[4]);
            else return 2;
            return 0;
        }
        catch (Exception error) { Console.Error.WriteLine(error.Message); return 1; }
        finally { foreach (var pin in pins) pin.Dispose(); }
    }
}
