[Setup]
AppId={{A413A00B-88C0-4D93-9C99-53DFF0C05F71}
AppName=bunshin
AppVersion={#Version}
AppPublisher=bunshin
AppPublisherURL=https://github.com/EdisonZhu33/bunshin
AppSupportURL=https://github.com/EdisonZhu33/bunshin
DefaultDirName={autopf}\bunshin Setup
DisableDirPage=yes
DisableProgramGroupPage=yes
DisableWelcomePage=no
UsePreviousAppDir=no
UsePreviousLanguage=no
LanguageDetectionMethod=none
ShowLanguageDialog=yes
PrivilegesRequired=admin
ArchitecturesAllowed=x64os
ArchitecturesInstallIn64BitMode=x64os
WizardStyle=modern
LicenseFile={#LicenseText}
OutputDir={#Dist}
OutputBaseFilename=bunshin-setup-{#Version}
Compression=lzma2/fast
SolidCompression=no
CloseApplications=no

[Languages]
Name: "zh"; MessagesFile: "ChineseSimplified.isl"
Name: "en"; MessagesFile: "compiler:Default.isl"

[Messages]
zh.WelcomeLabel2=bunshin 让你在一台电脑上使用 AI，通过 SSH 操作你授权的其他电脑。你可以为每台电脑设置允许的操作。
en.WelcomeLabel2=With bunshin, an AI on one computer can operate your other computers over SSH. You choose which actions each computer allows.
zh.ConfirmUninstall=卸载 bunshin 将移除本机的 bunshin 密钥、机器列表和守门数据。继续吗？
en.ConfirmUninstall=Uninstalling bunshin removes this account's bunshin keys, machine list and gate data. Continue?

[CustomMessages]
zh.Purpose=用途
en.Purpose=Purpose
zh.ChooseRole=你准备怎样使用这台电脑？
en.ChooseRole=How will you use this computer?
zh.RoleHint=允许 AI 操作这台电脑需要 Windows OpenSSH Server。离线安装时，请先准备好该系统组件。
en.RoleHint=Hosting requires Windows OpenSSH Server. For an offline installation, have this Windows component available locally.
zh.Gate=这台电脑要让 AI 操作
en.Gate=Allow AI to operate this computer
zh.Client=这台电脑只用来访问别的机器
en.Client=Use this computer only to access other machines
zh.Pair=配对码（可选）
en.Pair=Pairing code (optional)
zh.PairHint=粘贴另一台电脑生成的配对码，或留空稍后配对。
en.PairHint=Paste a code from the other computer, or leave it empty to pair later.
zh.InvalidCode=请粘贴完整的 bunshin 配对码。
en.InvalidCode=Paste the complete bunshin pairing code.
zh.Admin=桌面助手以管理员身份运行
en.Admin=Run the desktop helper as administrator
zh.Working=正在安装 bunshin。详细输出写入 %1
en.Working=Installing bunshin. Output is being written to %1
zh.Failed=安装失败（%1）。请检查日志后重试：%2
en.Failed=Setup failed (%1). Check the log and retry. %2
zh.ViewLog=查看安装输出
en.ViewLog=View installation output
zh.UninstallFailed=卸载失败（%1）。请重试。
en.UninstallFailed=Uninstall failed (%1). Please retry.

zh.Password=管理密码
en.Password=Management passphrase
zh.Confirm=再次输入管理密码
en.Confirm=Confirm management passphrase
zh.SavePassword=请妥善保存这个密码。管理其他电脑的权限时需要它，遗忘后无法找回。
en.SavePassword=Keep this passphrase somewhere safe. You need it to manage permissions on other computers. It cannot be recovered.
zh.PasswordError=请输入管理密码，并确保两次输入一致。
en.PasswordError=Enter a passphrase and confirm it with the same value.

[Files]
Source: "{#Dist}\app\*"; DestDir: "{tmp}\app"; Flags: recursesubdirs createallsubdirs deleteafterinstall ignoreversion
Source: "{#NodeZip}"; DestDir: "{tmp}"; DestName: "node-win-x64.zip"; Flags: deleteafterinstall ignoreversion nocompression
Source: "{#Engine}"; DestDir: "{tmp}"; DestName: "engine-win-x64.tgz"; Flags: deleteafterinstall ignoreversion nocompression
Source: "{#Dist}\uninstall.ps1"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#Dist}\install.ps1"; DestDir: "{tmp}"; Flags: ignoreversion deleteafterinstall; AfterInstall: RunInstall

[Run]
Filename: "{sys}\notepad.exe"; Parameters: """{code:LogFile}"""; Flags: postinstall nowait skipifsilent unchecked runasoriginaluser; Description: "{cm:ViewLog}"

[Code]
type
  TMapSecurity = record
    Size, Descriptor, InheritHandle: LongWord;
  end;

function ConvertDescriptor(SDDL: String; Revision: LongWord; var SD: LongWord; Size: LongWord): Boolean;
  external 'ConvertStringSecurityDescriptorToSecurityDescriptorW@advapi32.dll stdcall';
function LocalFree(Block: LongWord): LongWord;
  external 'LocalFree@kernel32.dll stdcall';
function CreateMap(FileHandle: LongWord; var Security: TMapSecurity; Protect, SizeHigh, SizeLow: LongWord; Name: String): LongWord;
  external 'CreateFileMappingW@kernel32.dll stdcall setuponly';
function MapView(Handle, Access, OffsetHigh, OffsetLow, Size: LongWord): LongWord;
  external 'MapViewOfFile@kernel32.dll stdcall setuponly';
function Unmap(Address: LongWord): Boolean;
  external 'UnmapViewOfFile@kernel32.dll stdcall setuponly';
procedure CopySecret(Destination: LongWord; Source: String; Count: LongWord);
  external 'RtlMoveMemory@kernel32.dll stdcall setuponly';
function CloseMap(Handle: LongWord): Boolean;
  external 'CloseHandle@kernel32.dll stdcall setuponly';
function CurrentPID: LongWord;
  external 'GetCurrentProcessId@kernel32.dll stdcall setuponly';

var
  Role: TInputOptionWizardPage;
  Pairing, Password: TInputQueryWizardPage;
  Admin: TNewCheckBox;
  OutputLog: String;

function LogFile(Param: String): String;
begin
  Result := OutputLog;
end;

procedure InitializeWizard;
begin
  Role := CreateInputOptionPage(wpLicense, CustomMessage('Purpose'), CustomMessage('ChooseRole'),
    CustomMessage('RoleHint'), True, False);
  Role.Add(CustomMessage('Gate'));
  Role.Add(CustomMessage('Client'));
  Role.SelectedValueIndex := 0;
  Pairing := CreateInputQueryPage(Role.ID, CustomMessage('Pair'), '', CustomMessage('PairHint'));
  Pairing.Add(CustomMessage('Pair'), False);
  Admin := TNewCheckBox.Create(Pairing);
  Admin.Parent := Pairing.Surface;
  Admin.Top := Pairing.Edits[0].Top + Pairing.Edits[0].Height + ScaleY(16);
  Admin.Width := Pairing.SurfaceWidth;
  Admin.Caption := CustomMessage('Admin');
  Password := CreateInputQueryPage(Pairing.ID, CustomMessage('Password'), '', CustomMessage('SavePassword'));
  Password.Add(CustomMessage('Password'), True);
  Password.Add(CustomMessage('Confirm'), True);
  Password.Edits[0].MaxLength := 32766;
  Password.Edits[1].MaxLength := 32766;
end;

procedure CurPageChanged(CurPageID: Integer);
begin
  if CurPageID = Pairing.ID then Admin.Visible := Role.SelectedValueIndex = 0;
end;

function HasAdminKey: Boolean;
var
  Home: String;
begin
  Home := GetEnv('BUNSHIN_HOME');
  if Home = '' then Home := AddBackslash(GetEnv('USERPROFILE')) + '.bunshin';
  Result := FileExists(AddBackslash(Home) + 'keys\admin.pem');
end;

function ShouldSkipPage(PageID: Integer): Boolean;
begin
  Result := (PageID = Password.ID) and HasAdminKey;
end;

function NextButtonClick(CurPageID: Integer): Boolean;
var
  Code: String;
  I: Integer;
begin
  Result := True;
  if CurPageID = Password.ID then begin
    Result := (Password.Values[0] <> '') and (Password.Values[0] = Password.Values[1]);
    if not Result then MsgBox(CustomMessage('PasswordError'), mbError, MB_OK);
    Exit;
  end;
  if CurPageID <> Pairing.ID then Exit;
  Code := Trim(Pairing.Values[0]);
  if Code = '' then Exit;
  Result := (Copy(Code, 1, 9) = 'bunshin1.') and (Length(Code) > 9);
  for I := 10 to Length(Code) do
    if Pos(Code[I], 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_') = 0 then Result := False;
  if not Result then MsgBox(CustomMessage('InvalidCode'), mbError, MB_OK);
end;

function CreateSecretMap(Name, Value: String): LongWord;
var
  SA: TMapSecurity;
  Address, Handle, Bytes: LongWord;
  PackedValue: String;
begin
  SA.Size := SizeOf(SA);
  SA.InheritHandle := 0;
  if not ConvertDescriptor('D:P(A;;GA;;;SY)(A;;GA;;;BA)', 1, SA.Descriptor, 0) then
    RaiseException(SysErrorMessage(DLLGetLastError));
  PackedValue := Chr(Length(Value)) + Value;
  Bytes := Length(PackedValue) * 2;
  try
    Handle := CreateMap($FFFFFFFF, SA, 4, 0, Bytes, Name);
    if Handle = 0 then RaiseException(SysErrorMessage(DLLGetLastError));
    if DLLGetLastError = 183 then begin
      CloseMap(Handle);
      RaiseException('Passphrase channel already exists.');
    end;
  finally
    LocalFree(SA.Descriptor);
  end;
  try
    Address := MapView(Handle, 2, 0, 0, Bytes);
    if Address = 0 then RaiseException(SysErrorMessage(DLLGetLastError));
    try
      CopySecret(Address, PackedValue, Bytes);
    finally
      Unmap(Address);
    end;
    Result := Handle;
  except
    CloseMap(Handle);
    RaiseException(GetExceptionMessage);
  end;
end;

procedure RunInstall;
var
  Args, Tmp, MapName: String;
  Handle: LongWord;
  RC: Integer;
begin
  Tmp := ExpandConstant('{tmp}');
  OutputLog := ExpandConstant('{app}\install-') + GetDateTimeString('yyyymmdd-hhnnss', '', '') + '.log';
  WizardForm.StatusLabel.Caption := FmtMessage(CustomMessage('Working'), [OutputLog]);
  Args := '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "' + Tmp + '\install.ps1" -Quiet -FromDir "' +
    Tmp + '\app" -EngineFrom "' + Tmp + '\engine-win-x64.tgz" -NodeFrom "' + Tmp + '\node-win-x64.zip" -LogPath "' + OutputLog + '"';
  if Role.SelectedValueIndex = 1 then Args := Args + ' -ClientOnly'
  else if Admin.Checked then Args := Args + ' -DesktopElevated';
  if Trim(Pairing.Values[0]) <> '' then Args := Args + ' -Pair "' + Trim(Pairing.Values[0]) + '"';
  Handle := 0;
  try
    if not HasAdminKey then begin
      if Password.Values[0] = '' then RaiseException(CustomMessage('PasswordError'));
      MapName := 'Local\bunshin-setup-' + IntToStr(CurrentPID);
      Handle := CreateSecretMap(MapName, Password.Values[0]);
      Args := Args + ' -PassphraseEnv BUNSHIN_SETUP_PASSPHRASE -PassphraseMap "' + MapName + '"';
    end;
    Password.Values[0] := '';
    Password.Values[1] := '';
    if not Exec(ExpandConstant('{sys}\WindowsPowerShell\v1.0\powershell.exe'), Args, Tmp, SW_HIDE, ewWaitUntilTerminated, RC) or (RC <> 0) then
      RaiseException(FmtMessage(CustomMessage('Failed'), [IntToStr(RC), OutputLog]));
  finally
    if Handle <> 0 then CloseMap(Handle);
  end;
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
var
  RC: Integer;
begin
  if CurUninstallStep <> usUninstall then Exit;
  if not Exec(ExpandConstant('{sys}\WindowsPowerShell\v1.0\powershell.exe'),
    '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "' + ExpandConstant('{app}\uninstall.ps1') + '" -Yes',
    ExpandConstant('{tmp}'), SW_HIDE, ewWaitUntilTerminated, RC) or (RC <> 0) then
    RaiseException(FmtMessage(CustomMessage('UninstallFailed'), [IntToStr(RC)]));
end;
