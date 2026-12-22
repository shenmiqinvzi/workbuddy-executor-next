import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../../src/config.mjs';
import { WbxError } from '../../src/util.mjs';
import { atomicWriteFile, chmodBestEffort, ensureDir, sha256 } from '../upgrade/lib/safe-fs.mjs';
import { defaultCommandRunner, runCommandList } from './lib/command-runner.mjs';

export const SERVICE_NAME = 'wbx-gateway';
export const SERVICE_MARKER_SCHEMA_VERSION = 1;
const DEFAULT_ENTRY = fileURLToPath(new URL('../../bin/wbx.mjs', import.meta.url));

function pathFor(platform) {
  return platform === 'win32' ? path.win32 : path.posix;
}

export function defaultEntryPath() {
  return DEFAULT_ENTRY;
}

export function resolveServiceLayout({
  platform = process.platform,
  env = process.env,
  configPath = null,
  dataDir = null,
  serviceName = SERVICE_NAME
} = {}) {
  const p = pathFor(platform);
  const home = platform === 'win32'
    ? (env.USERPROFILE || env.HOME || os.homedir())
    : (env.HOME || env.USERPROFILE || os.homedir());
  if (!home) throw new WbxError('HOME_REQUIRED', 'A HOME/USERPROFILE is required for a user-level service', { status: 400 });

  let stateDir;
  let serviceFile = null;
  let logDir = null;
  let stdoutPath = null;
  let stderrPath = null;
  let label = null;
  let taskName = null;

  if (platform === 'win32') {
    const appData = env.APPDATA || p.join(home, 'AppData', 'Roaming');
    stateDir = p.join(appData, serviceName);
    serviceFile = p.join(stateDir, `${serviceName}.cmd`);
    logDir = p.join(stateDir, 'logs');
    stdoutPath = p.join(logDir, 'gateway.log');
    stderrPath = stdoutPath;
    taskName = serviceName;
  } else if (platform === 'darwin') {
    stateDir = p.join(home, 'Library', 'Application Support', serviceName);
    serviceFile = p.join(home, 'Library', 'LaunchAgents', `com.wbx.gateway.plist`);
    logDir = p.join(stateDir, 'logs');
    stdoutPath = p.join(logDir, 'gateway.out.log');
    stderrPath = p.join(logDir, 'gateway.err.log');
    label = 'com.wbx.gateway';
  } else if (platform === 'linux') {
    const configHome = env.XDG_CONFIG_HOME || p.join(home, '.config');
    stateDir = p.join(configHome, serviceName);
    serviceFile = p.join(configHome, 'systemd', 'user', `${serviceName}.service`);
  } else {
    throw new WbxError('UNSUPPORTED_PLATFORM', `User services are implemented for win32, darwin, and linux; got ${platform}`, { status: 400 });
  }

  return {
    platform,
    serviceName,
    home: p.resolve(home),
    stateDir: p.resolve(stateDir),
    serviceFile: p.resolve(serviceFile),
    markerPath: p.join(p.resolve(stateDir), 'service.json'),
    logDir: logDir ? p.resolve(logDir) : null,
    stdoutPath: stdoutPath ? p.resolve(stdoutPath) : null,
    stderrPath: stderrPath ? p.resolve(stderrPath) : null,
    configPath: configPath ? p.resolve(configPath) : null,
    dataDir: dataDir ? p.resolve(dataDir) : null,
    label,
    taskName
  };
}

function serviceNameFromLayout(layout) {
  return layout.serviceName || SERVICE_NAME;
}

function xmlEscape(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function systemdQuote(value) {
  return `"${String(value)
    .replaceAll('\\', '\\\\')
    .replaceAll('"', '\\"')
    .replaceAll('%', '%%')
    .replaceAll('$', '$$')}"`;
}

function batchLiteral(value) {
  // Percent is expanded in batch files even inside ordinary quoted arguments.
  // Control characters are not valid Windows path characters.
  return String(value).replaceAll('%', '%%');
}

function plistQuote(value) {
  return xmlEscape(value);
}

function systemdUnit({ nodePath, entryPath, configPath, workingDirectory }) {
  const exec = [nodePath, entryPath, 'serve', '--config', configPath].map(systemdQuote).join(' ');
  return `[Unit]
Description=WorkBuddy Executor gateway (${SERVICE_NAME})
After=network.target

[Service]
Type=simple
WorkingDirectory=${systemdQuote(workingDirectory)}
ExecStart=${exec}
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
`;
}

function launchAgentPlist({ nodePath, entryPath, configPath, workingDirectory, label, stdoutPath, stderrPath }) {
  const args = [nodePath, entryPath, 'serve', '--config', configPath]
    .map((item) => `      <string>${plistQuote(item)}</string>`)
    .join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
  <dict>
    <key>Label</key>
    <string>${plistQuote(label)}</string>
    <key>ProgramArguments</key>
    <array>
${args}
    </array>
    <key>WorkingDirectory</key>
    <string>${plistQuote(workingDirectory)}</string>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <dict>
      <key>SuccessfulExit</key>
      <false/>
    </dict>
    <key>StandardOutPath</key>
    <string>${plistQuote(stdoutPath)}</string>
    <key>StandardErrorPath</key>
    <string>${plistQuote(stderrPath)}</string>
  </dict>
</plist>
`;
}

function windowsLauncher({ nodePath, entryPath, configPath, workingDirectory, logDir, stdoutPath }) {
  return `@echo off\r
setlocal\r
cd /d "${batchLiteral(workingDirectory)}"\r
if not exist "${batchLiteral(logDir)}" mkdir "${batchLiteral(logDir)}"\r
"${batchLiteral(nodePath)}" "${batchLiteral(entryPath)}" serve --config "${batchLiteral(configPath)}" >> "${batchLiteral(stdoutPath)}" 2>&1\r
`;
}

function requireDarwinUid(platform, uid) {
  if (platform !== 'darwin') return null;
  if (Number.isInteger(uid) && uid >= 0) return uid;
  if (typeof process.getuid === 'function') return process.getuid();
  throw new WbxError('UID_REQUIRED', 'A numeric uid is required to build macOS LaunchAgent plans on this host', { status: 400 });
}

function winAclCommands({ platform, env, files, dirs }) {
  if (platform !== 'win32') return [];
  const user = env.USERDOMAIN && env.USERNAME ? `${env.USERDOMAIN}\\${env.USERNAME}` : (env.USERNAME || env.USER || os.userInfo().username);
  const commands = [];
  for (const dir of dirs.filter(Boolean)) {
    commands.push({
      step: 'permission-dir',
      command: 'icacls.exe',
      args: [dir, '/inheritance:r', '/grant:r', `${user}:(OI)(CI)F`],
      allowFailure: false
    });
  }
  for (const file of files.filter(Boolean)) {
    commands.push({
      step: 'permission-file',
      command: 'icacls.exe',
      args: [file, '/inheritance:r', '/grant:r', `${user}:F`],
      allowFailure: false
    });
  }
  return commands;
}

function markerFor({ platform, layout, config, configPath, dataDir, nodePath, entryPath, tokenFile, now }) {
  return {
    schemaVersion: SERVICE_MARKER_SCHEMA_VERSION,
    kind: 'wbx-gateway-service',
    serviceName: serviceNameFromLayout(layout),
    platform,
    installedAt: now.toISOString(),
    configPath,
    dataDir,
    nodePath,
    entryPath,
    host: config.server?.host ?? '127.0.0.1',
    port: config.server?.port ?? 18765,
    tokenFile: tokenFile ?? null,
    serviceFile: layout.serviceFile,
    stateDir: layout.stateDir,
    logDir: layout.logDir
  };
}

export function buildInstallPlan({
  platform,
  layout,
  config,
  configPath,
  dataDir,
  nodePath,
  entryPath,
  tokenFile = null,
  env = process.env,
  uid = null,
  now = new Date()
}) {
  const p = pathFor(platform);
  const cwd = configPath ? p.dirname(configPath) : (dataDir || layout.home);
  const serviceName = serviceNameFromLayout(layout);
  const ensureDirs = [];
  const files = [];
  const serviceCommands = [];
  const posixPermissions = [];
  const removePaths = [layout.serviceFile, layout.markerPath];

  if (platform === 'win32') {
    ensureDirs.push(layout.stateDir, layout.logDir);
    files.push({
      path: layout.serviceFile,
      mode: 0o600,
      content: windowsLauncher({
        nodePath,
        entryPath,
        configPath,
        workingDirectory: cwd,
        logDir: layout.logDir,
        stdoutPath: layout.stdoutPath
      })
    });
    const task = layout.taskName || serviceName;
    const taskCommand = `cmd.exe /d /c ""${layout.serviceFile}""`;
    serviceCommands.push(
      {
        step: 'service-register',
        command: 'schtasks.exe',
        args: ['/Create', '/TN', task, '/SC', 'ONLOGON', '/TR', taskCommand, '/RL', 'LIMITED'],
        allowFailure: false
      },
      {
        step: 'service-start',
        command: 'schtasks.exe',
        args: ['/Run', '/TN', task],
        allowFailure: false
      }
    );
  } else if (platform === 'darwin') {
    const domainUid = requireDarwinUid(platform, uid);
    ensureDirs.push(layout.stateDir, layout.logDir, p.dirname(layout.serviceFile));
    files.push({
      path: layout.serviceFile,
      mode: 0o600,
      content: launchAgentPlist({
        nodePath,
        entryPath,
        configPath,
        workingDirectory: cwd,
        label: layout.label || 'com.wbx.gateway',
        stdoutPath: layout.stdoutPath,
        stderrPath: layout.stderrPath
      })
    });
    serviceCommands.push({
      step: 'service-register-start',
      command: 'launchctl',
      args: ['bootstrap', `gui/${domainUid}`, layout.serviceFile],
      allowFailure: false
    });
  } else if (platform === 'linux') {
    ensureDirs.push(layout.stateDir, p.dirname(layout.serviceFile));
    files.push({
      path: layout.serviceFile,
      mode: 0o600,
      content: systemdUnit({ nodePath, entryPath, configPath, workingDirectory: cwd })
    });
    serviceCommands.push(
      {
        step: 'service-reload',
        command: 'systemctl',
        args: ['--user', 'daemon-reload'],
        allowFailure: false
      },
      {
        step: 'service-enable-start',
        command: 'systemctl',
        args: ['--user', 'enable', '--now', `${serviceName}.service`],
        allowFailure: false
      }
    );
  } else {
    throw new WbxError('UNSUPPORTED_PLATFORM', `Unsupported service platform: ${platform}`, { status: 400 });
  }

  const permissionCommands = winAclCommands({
    platform,
    env,
    dirs: [layout.stateDir, layout.logDir],
    files: platform === 'win32'
      ? [configPath, tokenFile, layout.serviceFile]
      : []
  });
  if (platform !== 'win32') {
    if (layout.stateDir) posixPermissions.push({ path: layout.stateDir, mode: 0o700 });
    if (layout.logDir) posixPermissions.push({ path: layout.logDir, mode: 0o700 });
    posixPermissions.push({ path: layout.serviceFile, mode: 0o600 });
    if (configPath) posixPermissions.push({ path: configPath, mode: 0o600 });
    if (tokenFile) posixPermissions.push({ path: tokenFile, mode: 0o600 });
  }

  return {
    platform,
    serviceName,
    layout,
    configPath,
    dataDir,
    nodePath,
    entryPath,
    cwd,
    tokenFile,
    ensureDirs: [...new Set(ensureDirs.filter(Boolean))],
    files,
    removePaths,
    permissionCommands,
    posixPermissions,
    serviceCommands,
    marker: markerFor({ platform, layout, config, configPath, dataDir, nodePath, entryPath, tokenFile, now })
  };
}

export function buildUninstallPlan({ platform, layout, uid = null }) {
  const serviceName = serviceNameFromLayout(layout);
  const commands = [];
  const removePaths = [layout.serviceFile, layout.markerPath];
  if (platform === 'win32') {
    const task = layout.taskName || serviceName;
    commands.push(
      { step: 'service-stop', command: 'schtasks.exe', args: ['/End', '/TN', task], allowFailure: true },
      { step: 'service-unregister', command: 'schtasks.exe', args: ['/Delete', '/TN', task, '/F'], allowFailure: true }
    );
  } else if (platform === 'darwin') {
    const domainUid = requireDarwinUid(platform, uid);
    commands.push({
      step: 'service-unregister',
      command: 'launchctl',
      args: ['bootout', `gui/${domainUid}/${layout.label || 'com.wbx.gateway'}`],
      allowFailure: true
    });
  } else if (platform === 'linux') {
    commands.push(
      { step: 'service-stop', command: 'systemctl', args: ['--user', 'stop', `${serviceName}.service`], allowFailure: true },
      { step: 'service-disable', command: 'systemctl', args: ['--user', 'disable', `${serviceName}.service`], allowFailure: true }
    );
  } else {
    throw new WbxError('UNSUPPORTED_PLATFORM', `Unsupported service platform: ${platform}`, { status: 400 });
  }
  return {
    platform,
    serviceName,
    layout,
    commands,
    removePaths,
    preserved: ['config file', 'dataDir/SQLite database', 'token file', 'logs', 'backups']
  };
}

export function buildControlPlan({ action, platform, layout, uid = null }) {
  const serviceName = serviceNameFromLayout(layout);
  const commands = [];
  if (platform === 'win32') {
    const task = layout.taskName || serviceName;
    if (action === 'start') commands.push({ step: 'service-start', command: 'schtasks.exe', args: ['/Run', '/TN', task], allowFailure: false });
    else if (action === 'stop') commands.push({ step: 'service-stop', command: 'schtasks.exe', args: ['/End', '/TN', task], allowFailure: false });
    else if (action === 'restart') commands.push(
      { step: 'service-stop', command: 'schtasks.exe', args: ['/End', '/TN', task], allowFailure: true },
      { step: 'service-start', command: 'schtasks.exe', args: ['/Run', '/TN', task], allowFailure: false }
    );
    else if (action === 'status') commands.push({ step: 'service-status', command: 'schtasks.exe', args: ['/Query', '/TN', task, '/FO', 'LIST'], allowFailure: true });
    else throw new WbxError('UNSUPPORTED_ACTION', `Unsupported service action: ${action}`, { status: 400 });
  } else if (platform === 'darwin') {
    const domainUid = requireDarwinUid(platform, uid);
    const domain = `gui/${domainUid}`;
    const label = layout.label || 'com.wbx.gateway';
    if (action === 'start') commands.push({ step: 'service-start', command: 'launchctl', args: ['bootstrap', domain, layout.serviceFile], allowFailure: false });
    else if (action === 'stop') commands.push({ step: 'service-stop', command: 'launchctl', args: ['bootout', `${domain}/${label}`], allowFailure: false });
    else if (action === 'restart') commands.push(
      { step: 'service-stop', command: 'launchctl', args: ['bootout', `${domain}/${label}`], allowFailure: true },
      { step: 'service-start', command: 'launchctl', args: ['bootstrap', domain, layout.serviceFile], allowFailure: false }
    );
    else if (action === 'status') commands.push({ step: 'service-status', command: 'launchctl', args: ['print', `${domain}/${label}`], allowFailure: true });
    else throw new WbxError('UNSUPPORTED_ACTION', `Unsupported service action: ${action}`, { status: 400 });
  } else if (platform === 'linux') {
    const unit = `${serviceName}.service`;
    if (['start', 'stop', 'restart'].includes(action)) commands.push({ step: `service-${action}`, command: 'systemctl', args: ['--user', action, unit], allowFailure: false });
    else if (action === 'status') commands.push({ step: 'service-status', command: 'systemctl', args: ['--user', 'is-active', unit], allowFailure: true });
    else throw new WbxError('UNSUPPORTED_ACTION', `Unsupported service action: ${action}`, { status: 400 });
  } else {
    throw new WbxError('UNSUPPORTED_PLATFORM', `Unsupported service platform: ${platform}`, { status: 400 });
  }
  return { action, platform, serviceName, layout, commands };
}

export function readServiceMarker(layout) {
  if (!layout?.markerPath || !fs.existsSync(layout.markerPath)) return null;
  let marker;
  try {
    marker = JSON.parse(fs.readFileSync(layout.markerPath, 'utf8').replace(/^\uFEFF/, ''));
  } catch (error) {
    throw new WbxError('SERVICE_MARKER_INVALID', `Cannot parse ${layout.markerPath}: ${error.message}`, { status: 400 });
  }
  if (!marker || marker.kind !== 'wbx-gateway-service' || marker.schemaVersion !== SERVICE_MARKER_SCHEMA_VERSION) {
    throw new WbxError('SERVICE_MARKER_INVALID', `Unrecognized service marker: ${layout.markerPath}`, { status: 400 });
  }
  return marker;
}

function applyPosixPermissions(items) {
  for (const item of items) {
    if (!fs.existsSync(item.path)) continue;
    try {
      fs.chmodSync(item.path, item.mode);
    } catch (error) {
      throw new WbxError('PERMISSIONS_FAILED', `Could not set ${item.mode.toString(8)} on ${item.path}: ${error.message}`, { status: 500 });
    }
  }
}

function removeOwnedPaths(paths) {
  const removed = [];
  for (const item of paths.filter(Boolean)) {
    if (!fs.existsSync(item)) continue;
    fs.rmSync(item, { force: true });
    removed.push(item);
  }
  return removed;
}

export async function installService({
  platform = process.platform,
  env = process.env,
  configPath,
  nodePath = process.execPath,
  entryPath = DEFAULT_ENTRY,
  dryRun = false,
  force = false,
  runner = defaultCommandRunner,
  uid = undefined,
  now = new Date()
} = {}) {
  if (!configPath) throw new WbxError('CONFIG_REQUIRED', '--config <path> is required for service install', { status: 400 });
  const hostPath = path;
  const absConfig = hostPath.resolve(configPath);
  const absEntry = hostPath.resolve(entryPath);
  if (!fs.existsSync(absConfig)) throw new WbxError('CONFIG_NOT_FOUND', `Config not found: ${absConfig}`, { status: 404 });
  if (!fs.existsSync(absEntry)) throw new WbxError('ENTRY_NOT_FOUND', `Gateway entry not found: ${absEntry}`, { status: 404 });

  const baseLayout = resolveServiceLayout({ platform, env, configPath: absConfig, dataDir: null });
  const existingMarker = readServiceMarker(baseLayout);

  if (!existingMarker && fs.existsSync(baseLayout.serviceFile)) {
    throw new WbxError(
      'SERVICE_FILE_EXISTS',
      `Service registration file already exists without a matching ${SERVICE_NAME} marker: ${baseLayout.serviceFile}. Move it away or remove it manually before installing.`,
      { status: 409 }
    );
  }

  if (existingMarker && !force) {
    return {
      status: 'already-installed',
      changed: false,
      dryRun,
      installed: true,
      serviceName: SERVICE_NAME,
      platform,
      marker: existingMarker,
      layout: baseLayout,
      commands: []
    };
  }

  const configDir = hostPath.dirname(absConfig);
  let loaded;
  if (dryRun) {
    loaded = loadConfig({
      configPath: absConfig,
      env,
      cwd: configDir,
      overrides: { auth: { token: 'wbx-service-dry-run-placeholder' } }
    });
  } else {
    loaded = loadConfig({ configPath: absConfig, env, cwd: configDir });
  }
  const config = loaded.config;
  const dataDir = config.dataDir;
  const configuredTokenFile = hostPath.resolve(dataDir, config.auth?.tokenFile ?? 'token');
  let tokenFile = null;
  if (dryRun) {
    // The validation override above fills auth.token with a placeholder, so
    // inspect the unmodified file to decide whether a file-backed token exists.
    let inlineToken = null;
    try {
      const rawConfig = JSON.parse(fs.readFileSync(absConfig, 'utf8').replace(/^\uFEFF/, ''));
      inlineToken = typeof rawConfig?.auth?.token === 'string' && rawConfig.auth.token.length > 0 ? rawConfig.auth.token : null;
    } catch {
      inlineToken = null;
    }
    const tokenIsFile = !env.WBX_TOKEN && !inlineToken;
    tokenFile = tokenIsFile ? configuredTokenFile : null;
  } else {
    tokenFile = loaded.tokenSource === configuredTokenFile ? configuredTokenFile : null;
  }

  const layout = resolveServiceLayout({
    platform,
    env,
    configPath: absConfig,
    dataDir,
    nodePath: absNode(nodePath),
    entryPath: absEntry
  });
  const installPlan = buildInstallPlan({
    platform,
    layout,
    config,
    configPath: absConfig,
    dataDir,
    nodePath: absNode(nodePath),
    entryPath: absEntry,
    tokenFile,
    env,
    uid,
    now
  });

  let cleanupPlan = null;
  if (force && existingMarker) {
    cleanupPlan = buildUninstallPlan({ platform, layout, uid });
  }
  const preCommands = cleanupPlan?.commands ?? [];
  const removePaths = cleanupPlan?.removePaths ?? [];
  const allCommands = [
    ...preCommands,
    ...installPlan.permissionCommands,
    ...installPlan.serviceCommands
  ];
  const plan = {
    ...installPlan,
    preCommands,
    removePaths,
    commands: allCommands
  };

  if (dryRun) {
    return {
      status: 'planned',
      changed: false,
      dryRun: true,
      platform,
      serviceName: SERVICE_NAME,
      layout,
      plan: { ...plan, marker: installPlan.marker },
      existingMarker,
      commands: allCommands
    };
  }

  for (const dir of plan.ensureDirs) ensureDir(dir, { mode: 0o700 });
  const commandResults = [];
  if (preCommands.length) commandResults.push(...await runCommandList(preCommands, runner));
  const removed = removeOwnedPaths(removePaths);
  for (const file of plan.files) {
    atomicWriteFile(file.path, file.content, { mode: file.mode });
  }
  applyPosixPermissions(plan.posixPermissions);
  if (plan.permissionCommands.length) commandResults.push(...await runCommandList(plan.permissionCommands, runner));
  commandResults.push(...await runCommandList(plan.serviceCommands, runner));
  atomicWriteFile(layout.markerPath, `${JSON.stringify(installPlan.marker, null, 2)}\n`, { mode: 0o600 });

  return {
    status: existingMarker ? 'reinstalled' : 'installed',
    changed: true,
    dryRun: false,
    installed: true,
    platform,
    serviceName: SERVICE_NAME,
    layout,
    marker: installPlan.marker,
    removed,
    commandResults,
    commands: allCommands
  };
}

function absNode(nodePath) {
  return path.resolve(nodePath);
}

export async function uninstallService({
  platform = process.platform,
  env = process.env,
  layout = null,
  dryRun = false,
  force = false,
  runner = defaultCommandRunner,
  uid = undefined
} = {}) {
  const targetLayout = layout ?? resolveServiceLayout({ platform, env });
  const marker = readServiceMarker(targetLayout);
  if (!marker) {
    return { status: 'not-installed', changed: false, dryRun, platform, serviceName: SERVICE_NAME, layout: targetLayout, commands: [], removed: [] };
  }
  if (!dryRun && !force) {
    throw new WbxError('UNINSTALL_CONFIRMATION_REQUIRED', 'Uninstall removes only the user service and its marker; pass --force to confirm', { status: 409 });
  }
  const plan = buildUninstallPlan({ platform, layout: targetLayout, uid });
  if (dryRun) {
    return {
      status: 'planned',
      changed: false,
      dryRun: true,
      platform,
      serviceName: SERVICE_NAME,
      layout: targetLayout,
      plan,
      commands: plan.commands,
      preserved: plan.preserved
    };
  }
  const commandResults = await runCommandList(plan.commands, runner);
  const removed = removeOwnedPaths(plan.removePaths);
  return {
    status: 'uninstalled',
    changed: true,
    dryRun: false,
    platform,
    serviceName: SERVICE_NAME,
    layout: targetLayout,
    commands: plan.commands,
    commandResults,
    removed,
    preserved: plan.preserved
  };
}

export async function controlService({
  action,
  platform = process.platform,
  env = process.env,
  layout = null,
  dryRun = false,
  runner = defaultCommandRunner,
  uid = undefined
} = {}) {
  if (!['start', 'stop', 'restart'].includes(action)) {
    throw new WbxError('UNSUPPORTED_ACTION', `Unsupported control action: ${action}`, { status: 400 });
  }
  const targetLayout = layout ?? resolveServiceLayout({ platform, env });
  const marker = readServiceMarker(targetLayout);
  if (!marker) {
    throw new WbxError('SERVICE_NOT_INSTALLED', 'No wbx-gateway user service marker was found; install it first', { status: 404 });
  }
  const plan = buildControlPlan({ action, platform, layout: targetLayout, uid });
  if (dryRun) {
    return { status: 'planned', action, changed: false, dryRun: true, platform, serviceName: SERVICE_NAME, layout: targetLayout, commands: plan.commands, plan };
  }
  const commandResults = await runCommandList(plan.commands, runner);
  return { status: action === 'restart' ? 'restarted' : action === 'start' ? 'started' : 'stopped', action, changed: true, dryRun: false, platform, serviceName: SERVICE_NAME, layout: targetLayout, commands: plan.commands, commandResults, marker };
}

export async function checkGatewayHealth({ host = '127.0.0.1', port = 18765, timeoutMs = 3000, fetchImpl = null } = {}) {
  const probeHost = ['0.0.0.0', '::', '[::]'].includes(host) ? '127.0.0.1' : host;
  const authority = probeHost.includes(':') && !probeHost.startsWith('[') ? `[${probeHost}]` : probeHost;
  const url = `http://${authority}:${port}/health`;
  const doFetch = fetchImpl || globalThis.fetch;
  if (typeof doFetch !== 'function') return { ok: false, url, error: 'fetch is not available in this Node runtime' };
  try {
    const response = await doFetch(url, {
      method: 'GET',
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs)
    });
    const text = await response.text();
    let body = text;
    try { body = JSON.parse(text); } catch { /* keep text body */ }
    return { ok: response.ok && !(body && body.ok === false), status: response.status, url, body };
  } catch (error) {
    return { ok: false, url, error: error.message };
  }
}

function managerState(platform, result) {
  const stdout = (result?.stdout ?? '').trim();
  if (!result || result.code !== 0) return platform === 'linux' ? 'inactive' : 'not-registered';
  if (platform === 'linux') return stdout.split(/\r?\n/)[0] || 'unknown';
  if (platform === 'darwin') return /state\s*=\s*running/.test(stdout) ? 'running' : 'loaded';
  return 'registered';
}

export async function statusService({
  platform = process.platform,
  env = process.env,
  layout = null,
  marker: markerOverride = undefined,
  configPath = null,
  runner = defaultCommandRunner,
  healthCheck = null,
  uid = undefined,
  timeoutMs = 3000,
  fetchImpl = null
} = {}) {
  const targetLayout = layout ?? resolveServiceLayout({ platform, env, configPath: configPath ?? null });
  const marker = markerOverride !== undefined ? markerOverride : readServiceMarker(targetLayout);
  let host = marker?.host ?? null;
  let port = marker?.port ?? null;
  let effectiveConfigPath = configPath ?? marker?.configPath ?? null;

  if ((!host || !port) && effectiveConfigPath && fs.existsSync(effectiveConfigPath)) {
    try {
      const loaded = loadConfig({
        configPath: effectiveConfigPath,
        env,
        cwd: path.dirname(effectiveConfigPath),
        overrides: { auth: { token: 'wbx-service-status-placeholder' } }
      });
      host = host ?? loaded.config.server?.host ?? null;
      port = port ?? loaded.config.server?.port ?? null;
    } catch {
      // Service registration can still be reported even if the config drifted.
    }
  }

  const control = buildControlPlan({ action: 'status', platform, layout: targetLayout, uid });
  const statusCommand = control.commands[0];
  let result;
  try {
    result = await runner(statusCommand.command, statusCommand.args, { allowFailure: true, step: statusCommand.step });
  } catch (error) {
    result = { command: statusCommand.command, args: statusCommand.args, code: 127, stdout: '', stderr: error.message };
  }
  const normalized = { command: statusCommand.command, args: statusCommand.args, code: result?.code ?? 127, stdout: result?.stdout ?? '', stderr: result?.stderr ?? '' };
  let health;
  if (healthCheck) health = await healthCheck({ host, port });
  else if (host && port) health = await checkGatewayHealth({ host, port, timeoutMs, fetchImpl });
  else health = { ok: false, error: 'host/port unknown; pass --config or install the service first' };

  return {
    platform,
    serviceName: SERVICE_NAME,
    installed: Boolean(marker),
    registered: normalized.code === 0,
    managerState: managerState(platform, normalized),
    managerStatus: normalized,
    health,
    healthy: Boolean(health?.ok),
    configPath: effectiveConfigPath,
    marker,
    layout: targetLayout
  };
}

export function serviceLayoutForHost(platform = process.platform, env = process.env) {
  return resolveServiceLayout({ platform, env });
}

export function markerDigest(marker) {
  return sha256(JSON.stringify(marker));
}
