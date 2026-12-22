# Toki 的 MCP 传话程序（PowerShell 版，Windows 自带，不需要装 Node.js）
# 作用：AI 软件通过 stdin/stdout 说 MCP 协议，这里把每条消息带上口令转给本机正在运行的 Toki（127.0.0.1）。
# Toki 没开时：握手照常完成，工具列表用上次缓存的，调用工具会提示「请先打开 Toki」。
$ErrorActionPreference = 'Stop'

$utf8 = New-Object System.Text.UTF8Encoding($false)
$stdin = New-Object System.IO.StreamReader([Console]::OpenStandardInput(), $utf8)
$stdout = [Console]::OpenStandardOutput()
$NotRunning = '连不上 Toki：请先打开 Toki，并在「设置 → AI 软件控制」里打开「允许 AI 软件控制 Toki」。'
$Protocols = @('2025-06-18', '2025-11-25', '2025-03-26', '2024-11-05')

function Send-Line([string]$text) {
  $bytes = $utf8.GetBytes($text + "`n")
  $stdout.Write($bytes, 0, $bytes.Length)
  $stdout.Flush()
}

function Get-DataFile([string]$name) {
  $dirs = @()
  if ($env:TOKI_DATA_DIR) { $dirs += $env:TOKI_DATA_DIR }
  $dirs += (Join-Path $PSScriptRoot '..\data')          # 开发版
  $dirs += (Join-Path $env:APPDATA 'Toki\data')          # 安装版
  $best = $null
  foreach ($d in $dirs) {
    $f = Join-Path $d $name
    if (Test-Path -LiteralPath $f) {
      $item = Get-Item -LiteralPath $f
      if (-not $best -or $item.LastWriteTimeUtc -gt $best.LastWriteTimeUtc) { $best = $item }
    }
  }
  return $best
}

function Read-DataJson([string]$name) {
  $f = Get-DataFile $name
  if (-not $f) { return $null }
  try { return ([System.IO.File]::ReadAllText($f.FullName, $utf8) | ConvertFrom-Json) } catch { return $null }
}

# id 原样放回（数字还是字符串保持不变）
function Format-Id($id) {
  if ($null -eq $id) { return 'null' }
  if ($id -is [string]) { return (ConvertTo-Json $id -Compress) }
  return [string]$id
}

function Send-Result($id, [string]$resultJson) { Send-Line ('{"jsonrpc":"2.0","id":' + (Format-Id $id) + ',"result":' + $resultJson + '}') }
function Send-Error($id, [int]$code, [string]$message) { Send-Line ('{"jsonrpc":"2.0","id":' + (Format-Id $id) + ',"error":{"code":' + $code + ',"message":' + (ConvertTo-Json $message -Compress) + '}}') }

function Invoke-Toki([string]$line) {
  $info = Read-DataJson 'mcp.json'
  if (-not $info -or -not $info.port -or -not $info.token) { throw 'NO_TOKI' }
  $req = [System.Net.HttpWebRequest]::Create("http://127.0.0.1:$($info.port)/mcp")
  $req.Method = 'POST'
  $req.Proxy = $null          # 不走系统代理
  $req.KeepAlive = $false
  $req.Timeout = 120000
  $req.ReadWriteTimeout = 120000
  $req.ContentType = 'application/json; charset=utf-8'
  $req.Headers['Authorization'] = "Bearer $($info.token)"
  $body = $utf8.GetBytes($line)
  $req.ContentLength = $body.Length
  try {
    $rs = $req.GetRequestStream(); $rs.Write($body, 0, $body.Length); $rs.Close()
    $resp = $req.GetResponse()
  } catch [System.Net.WebException] {
    if ($_.Exception.Response -and [int]$_.Exception.Response.StatusCode -ne 401) { $resp = $_.Exception.Response } else { throw 'NO_TOKI' }
  }
  $code = [int]$resp.StatusCode
  $reader = New-Object System.IO.StreamReader($resp.GetResponseStream(), $utf8)
  $text = $reader.ReadToEnd()
  $resp.Close()
  if ($code -eq 204) { return $null }
  return $text.Trim()
}

while ($null -ne ($line = $stdin.ReadLine())) {
  $line = $line.Trim()
  if (-not $line) { continue }
  try { $msg = $line | ConvertFrom-Json } catch { Send-Error $null -32700 'Parse error'; continue }
  $hasId = $msg.PSObject.Properties.Name -contains 'id' -and $null -ne $msg.id
  if ($msg.method -eq 'initialize') {
    $asked = $null
    if ($msg.params) { $asked = $msg.params.protocolVersion }
    $ver = if ($Protocols -contains $asked) { $asked } else { $Protocols[0] }
    Send-Result $msg.id ('{"protocolVersion":"' + $ver + '","capabilities":{"tools":{"listChanged":false}},"serverInfo":{"name":"toki","title":"Toki","version":"1.1.0"}}')
    continue
  }
  try {
    $out = Invoke-Toki $line
    if ($hasId -and $out) { Send-Line $out }
  } catch {
    if (-not $hasId) { continue }
    $err = [string]$_.Exception.Message
    if ($err -eq 'NO_TOKI' -or $_.TargetObject -eq 'NO_TOKI') { $err = $NotRunning }
    switch ($msg.method) {
      'tools/list' {
        $cache = Get-DataFile 'mcp-tools.json'
        if (-not $cache) { $own = Join-Path $PSScriptRoot 'mcp-tools.json'; if (Test-Path -LiteralPath $own) { $cache = Get-Item -LiteralPath $own } }
        if ($cache) { Send-Result $msg.id ([System.IO.File]::ReadAllText($cache.FullName, $utf8).Trim()) } else { Send-Result $msg.id '{"tools":[]}' }
      }
      'ping' { Send-Result $msg.id '{}' }
      'tools/call' { Send-Result $msg.id ('{"isError":true,"content":[{"type":"text","text":' + (ConvertTo-Json $err -Compress) + '}]}') }
      default { Send-Error $msg.id -32000 $err }
    }
  }
}
