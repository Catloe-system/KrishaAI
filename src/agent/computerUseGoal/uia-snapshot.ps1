# uia-snapshot.ps1
# ---------------------------------------------------------------------------
# Reads the FOREGROUND window's UI Automation tree and prints ONE line of JSON:
#   {"title":"Untitled - Notepad","app":"notepad","elements":[{"id":"15","name":"Text editor",
#    "type":"ControlType.Document","bounds":{"x":0,"y":40,"width":800,"height":560},
#    "offscreen":false,"enabled":true,"patterns":{"value":"unsupported","text":"supported"},
#    "content":{"status":"ok","source":"text","text":"hello world","truncated":false}}],
#    "error":"","total":42,"max":300,"truncated":false,"elapsedMs":180}
#
# This is what lets Krisha VERIFY a result by reading the screen's text locally
# (no screenshot analysis, no AI call). It only READS; it never clicks or types.
#
# Per element: id (AutomationId), name, type (ControlType), bounds (null when the
# rectangle is empty), offscreen, enabled, and for the two patterns that can
# carry text whether each is "supported" / "unsupported" / "error". A pattern
# that is NOT supported is an unavailable property, not an empty value: the two
# are reported differently and must never be confused.
#
# "content" exists only for editable controls (ControlType.Edit / Document):
#   ok | empty            the text, from TextPattern (bounded read) or ValuePattern
#   unavailable           neither pattern is supported
#   withheld (password)   a password field is NEVER read
#   skipped (read-only)   a read-only document is not read: it is display, not input
#   skipped (read-only-status-unknown)  a Document whose read-only state cannot be told
#   skipped (text-read-budget)           the per-snapshot text-read budget was used up
#   error                 the pattern is supported but reading it failed
# Windows PowerShell 5.1 notes that the code relies on (verified on Windows 11):
#   - an exception in a .NET PROPERTY getter is swallowed: the value is $null. So $null means
#     "could not be read" and is never turned into an empty text, a false flag or 0;
#   - a static member that does not exist (a misspelled identifier) is silently $null. The
#     identifiers used here were checked against the loaded assemblies.
# "empty" means the control really is empty. At most $MaxTextChars characters are
# read from one control (truncated=true when there was more), so a large document
# is never collected whole.
#
# Try it by hand first:  open Calculator, type 1+1 Enter, then run
#   powershell -NoProfile -ExecutionPolicy Bypass -File uia-snapshot.ps1
# and confirm the output contains "Display is 2". If not, find the real element
# names with Accessibility Insights for Windows (free from Microsoft) and adjust
# readCalculatorDisplay() in calculatorRecipe.ts to match.
#
# The script is a FIXED INTERNAL script: no parameters, no user input, no
# side effects. It is written so it can be COLLAPSED TO A SINGLE LINE and still
# run — the host feeds it to the persistent PowerShell worker through stdin
# ("-Command -"), which executes it line by line. Therefore EVERY statement and
# EVERY function body is on ONE line, and the script never terminates the
# session itself (that would end the shared worker before the host's REQDONE
# marker); "no foreground window" is simply an empty snapshot.
#
# Verified live on Windows 11 (Calculator 11.2607.0.0):
#   title "Calculator", app "ApplicationFrameHost",
#   element id "CalculatorResults" named "Display is 2".
# ---------------------------------------------------------------------------

# Bounded element count — a fixed limit, never taken from the caller.
$MaxElements = 300
# Upper bound on the text read from ONE editable control (characters).
$MaxTextChars = 2000
# At most this many editable controls have their text read in one snapshot.
$MaxTextControls = 8
# The element loop stops after this many milliseconds and the snapshot says so
# (truncated=true), so a slow or hung window cannot run into the host's timeout.
$BudgetMs = 8000

# UTF-8 on the pipe. The default Windows PowerShell output encoding is the OEM
# code page (437/850) whenever the process has no console - and the tray starts
# the server in a HIDDEN window, so the worker that runs this script has no
# console. In CP437/CP850 a curly quote (U+201C/U+201D) is encoded as byte 0x22 -
# a literal double quote - which ends the JSON string early and makes the whole
# snapshot unparseable. The host decodes this stream as UTF-8 (server.ts), so the
# stream must BE UTF-8. No BOM: the protocol is line based and the first byte of
# every line must be the line's own.
$script:Utf8NoBom = New-Object System.Text.UTF8Encoding($false)
$OutputEncoding = $script:Utf8NoBom
[Console]::OutputEncoding = $script:Utf8NoBom

# Windows PowerShell 5.1 ConvertTo-Json can leave a control byte < 0x20 raw inside
# a string, which is INVALID JSON, and the host would reject the whole snapshot.
# JSON forbids raw control bytes in strings anyway, so any that survive the
# encoding are replaced with a space here. (Line breaks and tabs inside a value
# are already escaped by ConvertTo-Json, so document text keeps them.)
# The definition is deliberately on ONE line (see the note above).
function ConvertTo-SafeJson($obj) { $json = $obj | ConvertTo-Json -Depth 8 -Compress; return ($json -replace '[\x00-\x1F]', ' ') }

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
if (-not ([System.Management.Automation.PSTypeName]'W.KrishaFg').Type) { Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; using System.Text; namespace W { public static class KrishaFg { [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow(); [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int count); [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId); } }' }

# ---- helpers (one line each) ----------------------------------------------
# NOTE (verified on Windows PowerShell 5.1): an exception thrown by a .NET PROPERTY getter is
# swallowed by PowerShell - the property simply evaluates to $null, with no error even under
# ErrorActionPreference = Stop. (Method calls do throw.) So every property read below treats
# $null as "could not be read": never as an empty value, a false flag or a missing rectangle.
# The first $n characters, never splitting a UTF-16 surrogate pair.
function Limit-KrishaText($s, $n) { if ($null -eq $s) { return '' }; $t = [string]$s; if ($t.Length -gt $n) { if ($n -gt 0 -and [int]$t[$n - 1] -ge 55296 -and [int]$t[$n - 1] -le 56319) { $n = $n - 1 }; $t = $t.Substring(0, $n) }; return $t }
# TryGetCurrentPattern does not throw for an unsupported pattern; anything else that goes wrong is reported, never fatal.
function Get-KrishaPattern($e, $pattern) { $p = $null; try { if ($e.TryGetCurrentPattern($pattern, [ref]$p)) { return @{ status = 'supported'; pattern = $p } } else { return @{ status = 'unsupported' } } } catch { return @{ status = 'error'; error = Limit-KrishaText ([string]$_.Exception.Message) 160 } } }
# $true / $false when the control says whether it is read-only, $null when it does not say (or could not be asked).
# The identifier is IsReadOnlyAttribute (a public static field of TextPattern). A wrong name is NOT an
# error in PowerShell - it is silently $null - and GetAttributeValue($null) throws, which would make
# every Document look like "read-only status unknown" and its text would never be read.
function Get-KrishaReadOnly($vp, $tp) { $ro = $null; try { if ($tp.status -eq 'supported') { $a = $tp.pattern.DocumentRange.GetAttributeValue([System.Windows.Automation.TextPattern]::IsReadOnlyAttribute); if ($a -is [bool]) { $ro = $a } } } catch { }; try { if ($null -eq $ro -and $vp.status -eq 'supported') { $ir = $vp.pattern.Current.IsReadOnly; if ($null -ne $ir) { $ro = [bool]$ir } } } catch { }; return $ro }
function Read-KrishaTextPattern($tp) { try { $t = $tp.pattern.DocumentRange.GetText($MaxTextChars + 1); if ($null -eq $t) { return @{ status = 'error'; error = 'the text of the control could not be read' } }; $tr = ($t.Length -gt $MaxTextChars); $t = Limit-KrishaText $t $MaxTextChars; return @{ status = $(if ($t.Length -eq 0) { 'empty' } else { 'ok' }); source = 'text'; text = $t; truncated = $tr } } catch { return @{ status = 'error'; error = Limit-KrishaText ([string]$_.Exception.Message) 160 } } }
function Read-KrishaValuePattern($vp) { try { $raw = $vp.pattern.Current.Value; if ($null -eq $raw) { return @{ status = 'error'; error = 'the value of the control could not be read' } }; $v = [string]$raw; $tr = ($v.Length -gt $MaxTextChars); $v = Limit-KrishaText $v $MaxTextChars; return @{ status = $(if ($v.Length -eq 0) { 'empty' } else { 'ok' }); source = 'value'; text = $v; truncated = $tr } } catch { return @{ status = 'error'; error = Limit-KrishaText ([string]$_.Exception.Message) 160 } } }
function Read-KrishaContent($c, $typeName, $vp, $tp, $allow) { $pw = $c.IsPassword; if ($null -eq $pw -or $pw) { return @{ status = 'withheld'; reason = 'password' } }; if ($vp.status -ne 'supported' -and $tp.status -ne 'supported') { if ($vp.status -eq 'error') { return @{ status = 'error'; error = $vp.error } }; if ($tp.status -eq 'error') { return @{ status = 'error'; error = $tp.error } }; return @{ status = 'unavailable' } }; $ro = Get-KrishaReadOnly $vp $tp; if ($ro -eq $true) { return @{ status = 'skipped'; reason = 'read-only' } }; if ($null -eq $ro -and $typeName -eq 'ControlType.Document') { return @{ status = 'skipped'; reason = 'read-only-status-unknown' } }; if (-not $allow) { return @{ status = 'skipped'; reason = 'text-read-budget' } }; $r = $null; if ($tp.status -eq 'supported') { $r = Read-KrishaTextPattern $tp }; if (($null -eq $r -or $r.status -eq 'error') -and $vp.status -eq 'supported') { $r2 = Read-KrishaValuePattern $vp; if ($null -eq $r -or $r2.status -ne 'error') { $r = $r2 } }; return $r }
function Get-KrishaElement($e, $allow) { $c = $e.Current; if ($null -eq $c) { return $null }; $id = [string]$c.AutomationId; $name = [string]$c.Name; $typeName = ''; try { $typeName = [string]$c.ControlType.ProgrammaticName } catch { }; $isText = ($typeName -eq 'ControlType.Edit' -or $typeName -eq 'ControlType.Document'); if (-not $id -and -not $name -and -not $isText) { return $null }; $rec = [ordered]@{ id = $id; name = $name; type = $typeName }; try { $r = $c.BoundingRectangle; if ($null -eq $r) { $rec.bounds = $null; $rec.propertyError = 'the rectangle of the element could not be read' } elseif ($r.IsEmpty -or $r.Width -le 0 -or $r.Height -le 0) { $rec.bounds = $null } else { $rec.bounds = [ordered]@{ x = [int][Math]::Round($r.X); y = [int][Math]::Round($r.Y); width = [int][Math]::Round($r.Width); height = [int][Math]::Round($r.Height) } }; $o = $c.IsOffscreen; if ($null -ne $o) { $rec.offscreen = [bool]$o }; $g = $c.IsEnabled; if ($null -ne $g) { $rec.enabled = [bool]$g } } catch { $rec.bounds = $null; $rec.propertyError = Limit-KrishaText ([string]$_.Exception.Message) 160 }; $vp = Get-KrishaPattern $e ([System.Windows.Automation.ValuePattern]::Pattern); $tp = Get-KrishaPattern $e ([System.Windows.Automation.TextPattern]::Pattern); $rec.patterns = [ordered]@{ value = $vp.status; text = $tp.status }; if ($vp.status -eq 'error') { $rec.patterns['valueError'] = $vp.error }; if ($tp.status -eq 'error') { $rec.patterns['textError'] = $tp.error }; if ($isText) { $rec.content = Read-KrishaContent $c $typeName $vp $tp $allow }; return $rec }

# ---- foreground window ------------------------------------------------------
$h = [W.KrishaFg]::GetForegroundWindow()
$sb = New-Object System.Text.StringBuilder 512
$procId = [uint32]0
$app = ''
if ($h -ne [IntPtr]::Zero) { [void][W.KrishaFg]::GetWindowText($h, $sb, $sb.Capacity); [void][W.KrishaFg]::GetWindowThreadProcessId($h, [ref]$procId); try { $app = (Get-Process -Id $procId).ProcessName } catch { } }

# ---- the tree (read-only) ---------------------------------------------------
$elements = New-Object System.Collections.Generic.List[object]
$uiaError = ''
$total = 0
$truncated = $false
$elapsedMs = 0
$textReads = 0
$root = $null
# No foreground window is an EMPTY snapshot, not an error and not a reason to end the worker.
if ($h -ne [IntPtr]::Zero) { try { $root = [System.Windows.Automation.AutomationElement]::FromHandle($h) } catch { $uiaError = [string]$_.Exception.Message } }
if ($null -ne $root) { $sw = [System.Diagnostics.Stopwatch]::StartNew(); try { $all = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition); $total = $all.Count; foreach ($e in $all) { if ($elements.Count -ge $MaxElements -or $sw.ElapsedMilliseconds -gt $BudgetMs) { $truncated = $true; break }; try { $rec = Get-KrishaElement $e ($textReads -lt $MaxTextControls) } catch { continue }; if ($null -ne $rec) { $elements.Add($rec); if ($null -ne $rec['content'] -and ($rec['content']['status'] -eq 'ok' -or $rec['content']['status'] -eq 'empty' -or $rec['content']['status'] -eq 'error')) { $textReads++ } } } } catch { $uiaError = [string]$_.Exception.Message }; $elapsedMs = [int]$sw.ElapsedMilliseconds }

ConvertTo-SafeJson @{ title = $sb.ToString(); app = $app; elements = $elements; error = $uiaError; total = $total; max = $MaxElements; truncated = $truncated; elapsedMs = $elapsedMs }
