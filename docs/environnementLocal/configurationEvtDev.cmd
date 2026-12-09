: <<'WINDOWS_BATCH'
@echo off
setlocal DisableDelayedExpansion
set "SENZIO_SETUP_FILE=%~f0"
if not "%~2"=="" goto usage_error
if "%~1"=="--help" goto usage
if not "%~1"=="" if not "%~1"=="--sans-ia" goto usage_error
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -Command "$ErrorActionPreference = 'Stop'; $source = [IO.File]::ReadAllText($env:SENZIO_SETUP_FILE); $code = [regex]::Match($source, '(?ms)^# BEGIN WINDOWS POWERSHELL\r?\n(.*?)^# END WINDOWS POWERSHELL\r?$'); if (-not $code.Success) { throw 'Bloc Windows introuvable.' }; & ([scriptblock]::Create($code.Groups[1].Value))"
exit /b %ERRORLEVEL%
:usage_error
echo Argument inconnu. Utiliser --help.
exit /b 2
:usage
echo Usage : %~nx0
echo Installer les outils et dependances de developpement de Senzio.
exit /b 0
WINDOWS_BATCH

# Linux. Garder ce fichier en ASCII avec des fins de ligne LF pour cmd.exe et Bash.
set -euo pipefail

fail() { printf 'Erreur : %s\n' "$*" >&2; exit 1; }

(( $# <= 1 )) || fail 'Utiliser --help.'
case "${1:-}" in
  --help) printf 'Usage : bash %s\nInstaller les outils et dependances de developpement de Senzio.\n' "${0##*/}"; exit 0 ;;
  ''|--sans-ia) ;;
  *) fail 'Argument inconnu. Utiliser --help.' ;;
esac
[[ $(uname -s) == Linux ]] || fail 'Cette commande Bash est prevue pour Linux.'
[[ -z ${SUDO_USER:-} ]] || fail 'Relancez le script sans sudo. Il le demandera pour les installations systeme.'

project_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
while [[ ! -f $project_dir/apps/backend/package-lock.json || ! -f $project_dir/apps/frontend/package-lock.json ]]; do
  [[ $project_dir != / ]] || fail 'Racine du depot Senzio introuvable. Executer le script depuis sa copie dans le depot.'
  project_dir=$(dirname -- "$project_dir")
done
backend="$project_dir/apps/backend"
frontend="$project_dir/apps/frontend"
user_bin="$HOME/.local/bin"
data_dir="${XDG_DATA_HOME:-$HOME/.local/share}"
node_dir="$data_dir/senzio/node26"
scratch=$(mktemp -d)
node_staging=
trap 'rm -rf -- "$scratch"; if [[ -n $node_staging ]]; then rm -rf -- "$node_staging"; fi' EXIT

as_root() {
  if (( EUID == 0 )); then
    "$@"
  else
    command -v sudo >/dev/null || fail 'sudo est requis pour installer les paquets systeme.'
    sudo -- "$@"
  fi
}

install_linux_packages() {
  if command -v apt-get >/dev/null; then
    as_root apt-get update
    as_root env DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=l apt-get install -y --no-install-recommends "$@"
  elif command -v dnf >/dev/null; then
    as_root dnf install -y "$@"
  elif command -v pacman >/dev/null; then
    as_root pacman -S --needed --noconfirm "$@"
  elif command -v zypper >/dev/null; then
    as_root zypper --non-interactive install "$@"
  else
    fail "Gestionnaire de paquets inconnu. Installer $* puis relancer le script."
  fi
}

download() {
  curl --proto '=https' --proto-redir '=https' -fsSL --retry 3 -o "$2" "$1"
}

ensure_download_tools() {
  local -a required=()
  command -v curl >/dev/null || required+=(curl ca-certificates)
  if [[ ${1:-} == node ]]; then
    command -v tar >/dev/null || required+=(tar)
    command -v sha256sum >/dev/null || required+=(coreutils)
  fi
  if (( ${#required[@]} > 0 )); then install_linux_packages "${required[@]}"; fi
}

node_ready() {
  node -e 'process.exit(/^26\.\d+\.\d+$/.test(process.version.slice(1)) ? 0 : 1)' >/dev/null 2>&1 &&
    npm --version >/dev/null 2>&1
}

if ! node_ready; then
  export PATH="$node_dir/bin:$PATH"
  if [[ ! -x $node_dir/bin/node || ! -x $node_dir/bin/npm ]] || ! node_ready; then
    [[ ! -e $node_dir && ! -L $node_dir ]] ||
      fail "Installation Node.js incomplete. Renommer '$node_dir' puis relancer le script."
    case "$(uname -m)" in
      x86_64) node_arch=x64 ;;
      aarch64|arm64) node_arch=arm64 ;;
      *) fail "L'installation automatique de Node.js exige Linux x86_64 ou ARM64." ;;
    esac
    ensure_download_tools node
    printf 'Installation de Node.js 26 LTS et npm...\n'
    node_release=https://nodejs.org/dist/latest-v26.x
    download "$node_release/SHASUMS256.txt" "$scratch/node-checksums"
    read -r checksum archive < <(awk -v arch="$node_arch" '$2 ~ "^node-v26\\.[0-9]+\\.[0-9]+-linux-" arch "\\.tar\\.gz$" {print $1, $2; exit}' "$scratch/node-checksums") ||
      fail 'Archive Node.js 26 introuvable.'
    version=${archive%%-linux-*}
    download "https://nodejs.org/dist/${version#node-}/$archive" "$scratch/$archive"
    (cd -- "$scratch"; printf '%s  %s\n' "$checksum" "$archive" | sha256sum -c -)
    mkdir -p -- "${node_dir%/*}"
    node_staging=$(mktemp -d "${node_dir%/*}/.node26.XXXXXXXX")
    tar -xzf "$scratch/$archive" --strip-components=1 -C "$node_staging"
    [[ -x $node_staging/bin/node && -x $node_staging/bin/npm ]] || fail 'Archive Node.js 26 incomplete.'
    (export PATH="$node_staging/bin:$PATH"; node_ready) || fail 'Archive Node.js 26 ou npm inutilisable sur ce poste.'
    mv -T -- "$node_staging" "$node_dir"
    node_staging=
  fi
  # La detection precedente a pu mettre le chemin de l'ancien Node en cache.
  hash -r
  node_ready || fail 'Node.js ou npm indisponible apres installation.'
  mkdir -p -- "$user_bin"
  for tool in node npm npx; do
    link="$user_bin/$tool"
    [[ -x $node_dir/bin/$tool ]] || continue
    if [[ -L $link && $(readlink -- "$link") == "$data_dir/senzio/node24/bin/$tool" ]]; then
      ln -sfn -- "$node_dir/bin/$tool" "$link"
    elif [[ ! -e $link && ! -L $link ]]; then
      ln -s -- "$node_dir/bin/$tool" "$link"
    fi
  done
  printf 'Dans votre terminal de developpement, verifier la version avec node --version.\n'
  printf 'Si un ancien Node reste prioritaire, activer Node.js 26 dans ce terminal :\n'
  printf '  export PATH=%q:"$PATH"\n' "$node_dir/bin"
fi

printf 'Node.js actif : %s\n' "$(node --version)"
printf 'Installation des dependances npm...\n'
(cd -- "$frontend"; npm ci --include=dev)
(cd -- "$backend"; npm ci --include=dev)

if ! docker compose version >/dev/null 2>&1; then
  if [[ -n ${WSL_DISTRO_NAME:-} ]]; then
    fail 'Installer Docker Desktop et activer son integration WSL pour cette distribution : https://docs.docker.com/desktop/features/wsl/'
  elif [[ -f /etc/arch-release ]] && command -v pacman >/dev/null; then
    (( EUID == 0 )) || command -v sudo >/dev/null ||
      fail "Faire installer Docker et Compose par un administrateur avec 'pacman -S --needed docker docker-compose', puis relancer."
    printf 'Installation de Docker et Docker Compose avec pacman...\n'
    as_root pacman -S --needed --noconfirm docker docker-compose ||
      fail 'Installer Docker et Compose avec sudo pacman -S --needed docker docker-compose, puis relancer.'
    hash -r
    docker compose version >/dev/null 2>&1 || fail 'Docker Compose reste introuvable. Verifier le PATH et les paquets docker et docker-compose.'
  else
    fail 'Installer Docker Engine et le plugin Compose, puis relancer. Guide Ubuntu : https://docs.docker.com/engine/install/ubuntu/'
  fi
fi

if [[ -f /etc/arch-release ]] && ! docker info >/dev/null 2>&1; then
  printf '%s\n' \
    'Docker Compose est installe, mais le moteur Docker est inaccessible depuis ce terminal.' \
    'Pour demarrer le moteur local : sudo systemctl start docker.service' \
    'En cas de refus sur le socket, suivre la procedure pour votre compte :' \
    'https://docs.docker.com/engine/install/linux-postinstall/#manage-docker-as-a-non-root-user' >&2
fi

printf 'Outils et dependances prets. Projet : %s\n' "$project_dir"
exit 0

: <<'POWERSHELL_PAYLOAD'
# BEGIN WINDOWS POWERSHELL
$scriptDir = Split-Path -Parent $env:SENZIO_SETUP_FILE

function Invoke-Checked {
  param([string] $Program, [string[]] $Arguments)
  & $Program @Arguments
  if ($LASTEXITCODE -ne 0) { throw "$Program a retourne le code $LASTEXITCODE." }
}

function Update-ToolPath {
  $installed = @(
    [Environment]::GetEnvironmentVariable('Path', 'Machine')
    [Environment]::GetEnvironmentVariable('Path', 'User')
    "$env:LOCALAPPDATA\Microsoft\WinGet\Links"
    "$env:ProgramFiles\WinGet\Links"
  )
  $env:Path = (@($env:Path -split ';') + @($installed -split ';') |
    Where-Object { $_ } | Select-Object -Unique) -join ';'
}

function Test-Node {
  try {
    & node.exe -e "process.exit(/^26\.\d+\.\d+$/.test(process.version.slice(1)) ? 0 : 1)" *> $null
    if ($LASTEXITCODE -ne 0) { return $false }
    & npm.cmd --version *> $null
    return ($LASTEXITCODE -eq 0)
  } catch { return $false }
}

function Set-UserNodePath {
  param([string] $NodeDir)

  $key = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment')
  try {
    $userPath = $key.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
    $kind = [Microsoft.Win32.RegistryValueKind]::String
    if ($key.GetValueNames() -contains 'Path') { $kind = $key.GetValueKind('Path') }

    $nodeEntry = $null
    $otherEntries = @(foreach ($entry in ($userPath -split ';' | Where-Object { $_ })) {
      $resolved = $entry
      if ($kind -eq [Microsoft.Win32.RegistryValueKind]::ExpandString) {
        $resolved = [Environment]::ExpandEnvironmentVariables($entry)
      }
      if ($resolved.TrimEnd('\') -eq $NodeDir) {
        if ($null -eq $nodeEntry) { $nodeEntry = $entry }
      } else {
        $entry
      }
    })
    if ($null -eq $nodeEntry) { $nodeEntry = $NodeDir }

    $newPath = (@($nodeEntry) + $otherEntries) -join ';'
    if ($newPath -cne $userPath) {
      $key.SetValue('Path', $newPath, $kind)
      # Actualiser l'environnement des applications Windows, comme SetEnvironmentVariable.
      Add-Type -Namespace Senzio -Name UserEnvironment -MemberDefinition @'
[DllImport("user32.dll", CharSet = CharSet.Unicode)]
public static extern IntPtr SendMessageTimeout(IntPtr window, uint message, UIntPtr wParam,
    string lParam, uint flags, uint timeout, out UIntPtr result);
'@
      $result = [UIntPtr]::Zero
      [void][Senzio.UserEnvironment]::SendMessageTimeout([IntPtr]0xffff, 0x001a, [UIntPtr]::Zero, 'Environment', 2, 1000, [ref]$result)
    }
  } finally { $key.Dispose() }
}

function Set-UpNode {
  if (Test-Node) { return }
  $nodeRelativePath = 'Senzio\node26'
  $nodeDir = Join-Path $env:LOCALAPPDATA $nodeRelativePath
  $env:Path = "$nodeDir;$env:Path"
  if (-not (Test-Path -LiteralPath (Join-Path $nodeDir 'node.exe') -PathType Leaf) -or
      -not (Test-Path -LiteralPath (Join-Path $nodeDir 'npm.cmd') -PathType Leaf) -or
      -not (Test-Node)) {
    if (Test-Path -LiteralPath $nodeDir) {
      throw "Installation Node.js incomplete. Renommer '$nodeDir' puis relancer le script."
    }
    Write-Host 'Installation de Node.js 26 LTS et npm...'
    $arch = switch ($env:PROCESSOR_ARCHITEW6432, $env:PROCESSOR_ARCHITECTURE | Where-Object { $_ } | Select-Object -First 1) {
      'AMD64' { 'x64' }
      'ARM64' { 'arm64' }
      default { throw 'Architecture Windows prise en charge : x64 ou ARM64.' }
    }
    $release = 'https://nodejs.org/dist/latest-v26.x'
    $hashes = (Invoke-WebRequest -UseBasicParsing "$release/SHASUMS256.txt").Content
    $entry = [regex]::Match($hashes, "(?m)^([0-9a-f]{64})\s+(node-v26\.\d+\.\d+-win-$arch\.zip)\s*$")
    if (-not $entry.Success) { throw 'Archive Node.js 26 introuvable.' }
    $archiveName = $entry.Groups[2].Value
    $temp = Join-Path (Split-Path -Parent $nodeDir) ('.node26-' + [guid]::NewGuid())
    [IO.Directory]::CreateDirectory($temp) | Out-Null
    try {
      $archive = Join-Path $temp $archiveName
      $version = ($archiveName -split '-win-', 2)[0].Substring(5)
      Invoke-WebRequest -UseBasicParsing "https://nodejs.org/dist/$version/$archiveName" -OutFile $archive
      if ((Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash -ne $entry.Groups[1].Value) {
        throw 'Somme SHA256 Node.js incorrecte.'
      }
      Expand-Archive -LiteralPath $archive -DestinationPath $temp
      $expanded = Join-Path $temp ([IO.Path]::GetFileNameWithoutExtension($archiveName))
      $nodePath = $env:Path
      try {
        $env:Path = "$expanded;$nodePath"
        if (-not (Test-Path -LiteralPath (Join-Path $expanded 'node.exe') -PathType Leaf) -or
            -not (Test-Path -LiteralPath (Join-Path $expanded 'npm.cmd') -PathType Leaf) -or
            -not (Test-Node)) {
          throw 'Archive Node.js 26 ou npm inutilisable sur ce poste.'
        }
      } finally { $env:Path = $nodePath }
      [IO.Directory]::Move($expanded, $nodeDir)
    } finally {
      [IO.Directory]::Delete($temp, $true)
    }
  }
  if (-not (Test-Node)) { throw 'Node.js ou npm indisponible apres installation.' }
  Set-UserNodePath $nodeDir
  Write-Host 'Dans votre terminal de developpement, verifier la version avec node --version.'
  Write-Host 'Si un ancien Node reste prioritaire, activer Node.js 26 dans ce terminal :'
  Write-Host ('  CMD        set "PATH=%LOCALAPPDATA%\{0};%PATH%"' -f $nodeRelativePath)
  Write-Host ('  PowerShell $env:Path = "$env:LOCALAPPDATA\{0};$env:Path"' -f $nodeRelativePath)
}

try {
  $projectDir = $scriptDir
  while (-not (Test-Path -LiteralPath (Join-Path $projectDir 'apps\backend\package-lock.json') -PathType Leaf) -or
         -not (Test-Path -LiteralPath (Join-Path $projectDir 'apps\frontend\package-lock.json') -PathType Leaf)) {
    $projectDir = Split-Path -Parent $projectDir
    if (-not $projectDir) {
      throw 'Racine du depot Senzio introuvable. Executer le script depuis sa copie dans le depot.'
    }
  }
  $backend = Join-Path $projectDir 'apps\backend'
  $frontend = Join-Path $projectDir 'apps\frontend'
  Set-UpNode
  Write-Host "Node.js actif : $(& node.exe --version)"
  Write-Host 'Installation des dependances npm...'
  foreach ($app in @($frontend, $backend)) {
    Push-Location -LiteralPath $app
    try { Invoke-Checked npm.cmd @('ci', '--include=dev') } finally { Pop-Location }
  }

  Update-ToolPath
  try {
    Invoke-Checked docker.exe @('compose', 'version') *> $null
  } catch {
    throw 'Installer Docker Desktop avec Docker Compose, puis ouvrir un nouveau terminal et relancer. Guide : https://docs.docker.com/desktop/setup/install/windows-install/'
  }
  Write-Host "Outils et dependances prets. Projet : $projectDir"
} catch {
  [Console]::Error.WriteLine("Erreur : $($_.Exception.Message)")
  exit 1
}
# END WINDOWS POWERSHELL
POWERSHELL_PAYLOAD
