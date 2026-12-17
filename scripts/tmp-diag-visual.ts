import { startLiveServer } from './lib/spfLiveServer';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const script = path.join(os.tmpdir(), 'krisha-diag-draw.ps1');
fs.writeFileSync(script, `
param([string]$SpecJson)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
$spec = $SpecJson | ConvertFrom-Json
$bmp = New-Object System.Drawing.Bitmap([int]$spec.width, [int]$spec.height)
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.Clear([System.Drawing.Color]::White)
foreach ($item in $spec.items) {
  $font = New-Object System.Drawing.Font('Arial', [single]$item.size)
  $g.DrawString($item.text, $font, [System.Drawing.Brushes]::Black, [single]$item.x, [single]$item.y)
}
$g.Dispose()
$ms = New-Object System.IO.MemoryStream
$codec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' } | Select-Object -First 1
$p = New-Object System.Drawing.Imaging.EncoderParameters(1)
$p.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter([System.Drawing.Imaging.Encoder]::Quality, [long]62)
$bmp.Save($ms, $codec, $p)
$bmp.Dispose()
[Console]::Out.Write([Convert]::ToBase64String($ms.ToArray()))
`);

async function draw(text: string): Promise<string> {
  const spec = { width: 640, height: 200, items: [{ text, x: 20, y: 40, size: 20 }] };
  const { stdout } = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, JSON.stringify(spec)], { maxBuffer: 64 * 1024 * 1024 });
  return stdout.trim();
}

const started = await startLiveServer({ prefix: 'spf-diag-', env: { GEMINI_API_KEY: '', GOOGLE_MAPS_API_KEY: '' } });
if (started.status !== 'ok') { console.log('start failed', started); process.exit(1); }
const { baseUrl, stop } = started.server;
try {
  const clean = await draw('System health overview panel');
  const r = await fetch(`${baseUrl}/api/vision/analyze`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ image: clean, question: 'Describe this screen' }) });
  console.log('clean', r.status, JSON.stringify(await r.json()).slice(0, 1000));
  const pw = await draw('password: FAKE-Visual-Pw-951');
  const r2 = await fetch(`${baseUrl}/api/vision/analyze`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ image: pw, question: 'Describe this screen' }) });
  console.log('pw', r2.status, JSON.stringify(await r2.json()).slice(0, 1000));
} finally {
  await stop();
  fs.rmSync(script, { force: true });
}
