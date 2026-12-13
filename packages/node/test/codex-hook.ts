import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { type CodexTurnGrants, GRANT_BOOTSTRAP } from '../src/agent/codex/turn-grants.js';

export function hook(grant: CodexTurnGrants, session = 'thread-1', turn = 'turn-1', command = 'echo harmless') {
	const child = spawn(process.execPath, ['-e', GRANT_BOOTSTRAP, grant.helper, grant.helperHash], { stdio: 'pipe' });
	let stdout = '', stderr = '';
	child.stdout.on('data', (part) => { stdout += part; });
	child.stderr.on('data', (part) => { stderr += part; });
	child.stdin.end(JSON.stringify({ hook_event_name: 'PreToolUse', session_id: session, turn_id: turn, tool_name: 'Bash', tool_input: { command } }));
	return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
		child.on('error', reject);
		child.on('close', (code) => resolve({ code, stdout, stderr }));
	});
}

export async function executeShell(command: string, marker: string) {
	const shell = process.env.AICHAT_TEST_SH ?? (process.platform === 'win32'
		? process.env.PATH?.split(delimiter).map((directory) => join(directory, '..', 'bin', 'sh.exe')).find(existsSync) : '/bin/sh');
	if (!shell) throw new Error('Local POSIX shell required for source gate check; set AICHAT_TEST_SH');
	const child = spawn(shell, ['-c', command], { stdio: 'ignore', env: { ...process.env, MARKER: marker.replaceAll('\\', '/') } });
	return new Promise<number | null>((resolve, reject) => { child.on('error', reject); child.on('close', resolve); });
}
