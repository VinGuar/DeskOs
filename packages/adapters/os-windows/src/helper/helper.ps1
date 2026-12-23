# The DeskOS Windows helper, started by helper-client.ts with Windows
# PowerShell 5.1 (part of Windows 10 and 11, so nothing to install). The
# bootstrap command reads this script as line 1 of stdin; line 2 is the C#
# source in helper.cs. It compiles once, then WindowsHelper.Run answers JSON
# lines until stdin closes.
param([IO.TextReader]$Reader)
$ErrorActionPreference = 'Stop'
$source = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($Reader.ReadLine()))
Add-Type -TypeDefinition $source -ReferencedAssemblies System.Windows.Forms, System.Web.Extensions

# Toasts go through WinRT, which Windows PowerShell can load and plain C#
# compiled by Add-Type cannot. They show as Windows PowerShell until DeskOS
# has an app identity of its own (DECISIONS.md, M3-T03).
$notify = {
  param([string]$Title, [string]$Body, [string]$Tag)
  $null = [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]
  $null = [Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime]
  $text = '<text>' + [Security.SecurityElement]::Escape($Title) + '</text>'
  if ($Body) { $text += '<text>' + [Security.SecurityElement]::Escape($Body) + '</text>' }
  $xml = New-Object Windows.Data.Xml.Dom.XmlDocument
  $xml.LoadXml('<toast><visual><binding template="ToastGeneric">' + $text + '</binding></visual></toast>')
  $toast = New-Object Windows.UI.Notifications.ToastNotification $xml
  if ($Tag) { $toast.Tag = $Tag }
  $app = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\WindowsPowerShell\v1.0\powershell.exe'
  [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($app).Show($toast)
}

[DeskOs.WindowsHelper]::Run($Reader, [Action[string, string, string]]$notify)
