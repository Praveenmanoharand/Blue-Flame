using System;
using System.IO;
using System.IO.Compression;
using System.Reflection;
using System.Diagnostics;
using System.Windows.Forms;
using Microsoft.Win32;
class Installer {
 static void Extract(ZipArchive archive,string dest){foreach(var entry in archive.Entries){string target=Path.GetFullPath(Path.Combine(dest,entry.FullName));if(!target.StartsWith(dest+Path.DirectorySeparatorChar,StringComparison.OrdinalIgnoreCase))throw new Exception("Invalid installer path.");if(String.IsNullOrEmpty(entry.Name)){Directory.CreateDirectory(target);continue;}Directory.CreateDirectory(Path.GetDirectoryName(target));using(var input=entry.Open())using(var output=new FileStream(target,FileMode.CreateNew))input.CopyTo(output);}}
 [STAThread] static int Main(string[] args){try{
  var assembly=Assembly.GetExecutingAssembly();
  using(var payload=assembly.GetManifestResourceStream("PicCatchyPayload")){
   if(payload==null)throw new Exception("Missing installer payload.");
   using(var archive=new ZipArchive(payload,ZipArchiveMode.Read)){
    if(args.Length==1&&args[0]=="--self-test"){
     string temp=Path.GetFullPath(Path.GetTempPath()),fixture=Path.Combine(temp,"pc-installer-test-"+Guid.NewGuid().ToString("N"));Directory.CreateDirectory(fixture);
     try{Extract(archive,fixture);string app=Path.Combine(fixture,"PicCatchyConnect.exe");if(!File.Exists(app)||!File.Exists(Path.Combine(fixture,"watch-folder.js"))||!File.Exists(Path.Combine(fixture,"delivery-compression.js")))return 2;using(var child=Process.Start(new ProcessStartInfo(app,"--self-test"){UseShellExecute=false,CreateNoWindow=true})){if(!child.WaitForExit(15000)){child.Kill();return 3;}return child.ExitCode;}}
     finally{if(Path.GetFullPath(fixture).StartsWith(Path.Combine(temp,"pc-installer-test-"),StringComparison.OrdinalIgnoreCase))Directory.Delete(fixture,true);}
    }
    if(MessageBox.Show("Install PicCatchy Connect for this Windows account? Existing event photos and upload recovery state will not be changed.","PicCatchy Connect Setup",MessageBoxButtons.YesNo,MessageBoxIcon.Question)!=DialogResult.Yes)return 0;
    string root=Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),"PicCatchy","Applications");Directory.CreateDirectory(root);string dest=Path.Combine(root,"Connect-"+Guid.NewGuid().ToString("N"));Directory.CreateDirectory(dest);
    Extract(archive,dest);
    string exe=Path.Combine(dest,"PicCatchyConnect.exe");if(!File.Exists(exe))throw new Exception("Installer files are incomplete.");
    // Current user Start menu shortcut (no elevation required).
    try{Type t=Type.GetTypeFromProgID("WScript.Shell");dynamic shell=Activator.CreateInstance(t);dynamic shortcut=shell.CreateShortcut(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Programs),"PicCatchy Connect.lnk"));shortcut.TargetPath=exe;shortcut.WorkingDirectory=dest;shortcut.Save();}catch{}
    // Register a fixed action, never pass a URL or credential to the executable.
    try{using(var protocol=Registry.CurrentUser.CreateSubKey(@"Software\Classes\piccatchy-connect")){protocol.SetValue("","URL:PicCatchy Connect");protocol.SetValue("URL Protocol","");using(var command=protocol.CreateSubKey(@"shell\open\command"))command.SetValue("","\""+exe+"\" --open-pairing");}}catch{MessageBox.Show("Automatic app launch is unavailable. Open PicCatchy Connect from the Start menu after copying the website pairing.");}
    Process.Start(new ProcessStartInfo(exe){WorkingDirectory=dest,UseShellExecute=true});return 0;
   }
  }
 }catch(Exception e){MessageBox.Show("Setup could not finish: "+e.Message,"PicCatchy Connect Setup",MessageBoxButtons.OK,MessageBoxIcon.Error);return 1;}}
}
