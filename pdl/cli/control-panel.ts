import { spawn, type ChildProcessWithoutNullStreams } from 'child_process';
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from 'http';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { connect } from 'net';
import { join, resolve } from 'path';
import { TeamValidator } from '../../sim/team-validator';
import { Teams, type PokemonSet } from '../../sim/teams';
import { PDL_FORMAT_ID } from '../format';
import { validatePdlTeam } from '../validate-team';

const PANEL_PORT = Number(process.env.PORT) || Number(process.env.PANEL_PORT) || (process.env.SPACE_ID ? 7860 : 4173);
const SHOWDOWN_PORT = Number(process.env.SHOWDOWN_PORT) || 8000;
const IS_CLOUD_CONSTRAINED = Boolean(
	process.env.RENDER ||
	process.env.RENDER_EXTERNAL_HOSTNAME ||
	process.env.FLY_APP_NAME ||
	process.env.SPACE_ID ||
	process.env.CLOUD_CONSTRAINED === 'true'
);
const FOUL_ROOT = process.env.FOUL_ROOT || (existsSync(resolve(__dirname, '../../../../pdl-s4-foul-play')) ? resolve(__dirname, '../../../../pdl-s4-foul-play') : '/Users/amanery/PDL Vercel App/pdl-s4-foul-play');
const SAMPLES_DIR = existsSync(resolve(__dirname, '../samples'))
	? resolve(__dirname, '../samples')
	: resolve(__dirname, '../../../pdl/samples');
const BELIEF_PATH = process.env.BELIEF_PATH || (
	existsSync(join(FOUL_ROOT, 'pdl-belief-all-teams.json'))
		? join(FOUL_ROOT, 'pdl-belief-all-teams.json')
		: (existsSync(resolve(__dirname, '../samples/pdl-belief-all-teams.json'))
			? resolve(__dirname, '../samples/pdl-belief-all-teams.json')
			: (existsSync(resolve(__dirname, '../../../pdl/samples/pdl-belief-all-teams.json'))
				? resolve(__dirname, '../../../pdl/samples/pdl-belief-all-teams.json')
				: (existsSync(join(FOUL_ROOT, 'pdl-belief-adam-vs-connor.json'))
					? join(FOUL_ROOT, 'pdl-belief-adam-vs-connor.json')
					: (existsSync(resolve(__dirname, '../studies/adam-vs-steve-team-strategy/belief.json'))
						? resolve(__dirname, '../studies/adam-vs-steve-team-strategy/belief.json')
						: resolve(__dirname, '../../../pdl/studies/adam-vs-steve-team-strategy/belief.json')))))
);
const PANEL_TEAM_PATH = process.env.PANEL_TEAM_PATH || (existsSync('/tmp') ? '/tmp/pdl-foul-play-control-team.txt' : '/private/tmp/pdl-foul-play-control-team.txt');
const SAMPLE_PATHS: Record<string, string> = {
	adam: '/Users/amanery/Downloads/Adam Sample Team.txt',
	connor: '/Users/amanery/Downloads/Connor Sample Team.txt',
};

export function getSampleTeam(teamId: string, variationIndex = 1): string {
	const normalized = (teamId || '').toLowerCase().trim();
	const catalogPath = join(SAMPLES_DIR, 'pdl-all-coaches-10teams.json');
	if (existsSync(catalogPath)) {
		try {
			const catalog = JSON.parse(readFileSync(catalogPath, 'utf8'));
			const list = catalog[normalized];
			if (Array.isArray(list) && list.length > 0) {
				const match = list.find((item: any) => item.index === variationIndex) || list[0];
				if (match?.export) return match.export;
			}
		} catch {
			// fall back to file
		}
	}
	const bundledPath = join(SAMPLES_DIR, `${normalized}.txt`);
	const path = existsSync(bundledPath) ? bundledPath : SAMPLE_PATHS[normalized];
	if (!path || !existsSync(path)) throw new Error(`No saved sample file for ${normalized}.`);
	return readFileSync(path, 'utf8');
}

export function getAllSampleTeams(teamId: string): string[] {
	const normalized = (teamId || '').toLowerCase().trim();
	const catalogPath = join(SAMPLES_DIR, 'pdl-all-coaches-10teams.json');
	if (existsSync(catalogPath)) {
		try {
			const catalog = JSON.parse(readFileSync(catalogPath, 'utf8'));
			const list = catalog[normalized];
			if (Array.isArray(list) && list.length > 0) {
				const exports = list
					.map((item: any) => (typeof item?.export === 'string' ? item.export.trim() : ''))
					.filter(Boolean);
				if (exports.length > 0) return exports;
			}
		} catch {
			// fall back to single sample team
		}
	}
	return [getSampleTeam(normalized, 1)];
}

interface ControlStartInput {
	teamId: unknown;
	opponentTeamId?: unknown;
	matches: unknown;
	teamExport?: unknown;
	teamMode?: unknown;
}

export interface ControlStart {
	readonly teamId: string;
	readonly opponentTeamId?: string;
	readonly matches: number;
	readonly teamExport?: string;
	readonly teamMode?: 'random' | 'custom';
}

interface BeliefRosterPokemon { readonly species: string; readonly cost: number; }
interface BeliefTeam { readonly draftedTeraTypes: readonly string[]; readonly roster: readonly BeliefRosterPokemon[]; }
interface BeliefFile { readonly teams: Readonly<Record<string, BeliefTeam>>; }

interface ManagedProcess {
	readonly child: ChildProcessWithoutNullStreams;
	stdout: string;
	stderr: string;
}

export function formatProcessExit(processOutput: Pick<ManagedProcess, 'stdout' | 'stderr'>): string {
	return `Foul Play exited:\n${processOutput.stderr || processOutput.stdout || 'No startup output was captured.'}`;
}

/** Writes the current panel build to a stable path Foul Play can reopen for every challenge. */
export function saveControlBotTeam(teamExport: string, teamId?: string): string {
	const suffix = teamId ? `-${teamId.toLowerCase()}` : '';
	const tmpDir = existsSync('/tmp') ? '/tmp' : '/private/tmp';
	const path = join(tmpDir, `pdl-foul-play-control-team${suffix}.txt`);
	writeFileSync(path, teamExport, 'utf8');
	return path;
}

/** Writes all 10 preset teams for a coach to a directory so Foul Play picks one at random per battle. */
export function saveRandomBotTeamsDir(teamId: string): string {
	const teamKey = teamId.toLowerCase();
	const tmpDir = existsSync('/tmp') ? '/tmp' : '/private/tmp';
	const dirPath = join(tmpDir, `pdl-foul-play-random-${teamKey}`);
	rmSync(dirPath, { recursive: true, force: true });
	mkdirSync(dirPath, { recursive: true });
	const teams = getAllSampleTeams(teamKey);
	teams.forEach((teamExport, idx) => {
		writeFileSync(join(dirPath, `team-${idx + 1}.txt`), teamExport, 'utf8');
	});
	return dirPath;
}

interface ActiveBot {
	readonly teamId: string;
	readonly username: string;
	readonly child: ManagedProcess;
	readonly matches: number;
	readonly teamExport: string;
	readonly mode: 'random' | 'custom';
	readonly startedAt: number;
}

let showdown: ManagedProcess | null = null;
let lastShowdownLog = '';
let lastShowdownExit = '';
const activeBots = new Map<string, ActiveBot>();
let panelNotice = 'Ready.';

function text(value: unknown, field: string): string {
	if (typeof value !== 'string' || !value.trim()) throw new Error(`${field} is required.`);
	return value.trim();
}

/** Strictly validates the small JSON contract accepted by the local panel. */
export function parseControlStart(value: ControlStartInput): ControlStart {
	const teamId = text(value.teamId, 'Bot roster').toLowerCase();
	const rawOpponent = typeof value.opponentTeamId === 'string' ? value.opponentTeamId.trim().toLowerCase() : '';
	const opponentTeamId = rawOpponent || (teamId === 'adam' ? 'connor' : 'adam');
	if (teamId === rawOpponent) throw new Error('Bot and opponent rosters must be different.');
	const matches = typeof value.matches === 'number' ? value.matches : Number(value.matches);
	if (!Number.isInteger(matches) || matches < 1 || matches > 1000) throw new Error('Matches must be a whole number from 1 to 1000.');
	const teamMode = value.teamMode === 'random' ? 'random' : 'custom';
	const teamExport = teamMode === 'random'
		? (typeof value.teamExport === 'string' && value.teamExport.trim() ? value.teamExport.trim() : getSampleTeam(teamId, 1))
		: text(value.teamExport, 'Team export');
	return { teamId, opponentTeamId, matches, teamExport, teamMode };
}

export function encodeShowdownHost(host: string): string {
	const clean = host.replace(/^https?:\/\//, '').replace(/\/$/, '');
	return clean
		.replace(/-/g, '---')
		.replace(/\./g, '-')
		.replace(/:/g, '--');
}

/** Current maintained Showdown rewrite client pointed at this local server. */
export function buildControlClientUrl(): string {
	if (process.env.PUBLIC_URL) {
		const clean = process.env.PUBLIC_URL.replace(/^https?:\/\//, '').replace(/\/$/, '');
		return `https://${encodeShowdownHost(clean)}.psim.us/newclient`;
	}
	if (process.env.FLY_APP_NAME) {
		return `https://${encodeShowdownHost(`${process.env.FLY_APP_NAME}.fly.dev`)}.psim.us/newclient`;
	}
	if (process.env.RAILWAY_PUBLIC_DOMAIN) {
		return `https://${encodeShowdownHost(process.env.RAILWAY_PUBLIC_DOMAIN)}.psim.us/newclient`;
	}
	if (process.env.RENDER_EXTERNAL_HOSTNAME) {
		return `https://${encodeShowdownHost(process.env.RENDER_EXTERNAL_HOSTNAME)}.psim.us/newclient`;
	}
	if (process.env.SPACE_HOST) {
		return `https://${encodeShowdownHost(process.env.SPACE_HOST)}.psim.us/newclient`;
	}
	if (process.env.SPACE_ID) {
		const clean = process.env.SPACE_ID.replace('/', '-').toLowerCase();
		return `https://${encodeShowdownHost(`${clean}.hf.space`)}.psim.us/newclient`;
	}
	const host = process.env.SHOWDOWN_HOST || 'localhost';
	const port = process.env.SHOWDOWN_PORT ? Number(process.env.SHOWDOWN_PORT) : SHOWDOWN_PORT;
	return `https://${encodeShowdownHost(`${host}:${port}`)}.psim.us/newclient`;
}

let cachedBelief: BeliefFile | null = null;
function belief(): BeliefFile {
	if (cachedBelief) return cachedBelief;
	if (!existsSync(BELIEF_PATH)) throw new Error(`Missing local belief file: ${BELIEF_PATH}`);
	cachedBelief = JSON.parse(readFileSync(BELIEF_PATH, 'utf8')) as BeliefFile;
	return cachedBelief;
}

function toLeague(data: BeliefFile) {
	return { teams: Object.entries(data.teams).map(([id, team]) => ({
		id,
		name: id[0].toUpperCase() + id.slice(1),
		draftedTeraTypes: team.draftedTeraTypes.map(t => {
			const norm = t.toLowerCase();
			if (norm === 'fight') return 'Fighting';
			if (norm === 'psych') return 'Psychic';
			return norm[0].toUpperCase() + norm.slice(1);
		}),
		roster: team.roster.map(pokemon => ({ ...pokemon })),
	})) };
}

function validateBotTeam(start: ControlStart): PokemonSet[] {
	const data = belief();
	if (!data.teams[start.teamId]) throw new Error(`No local PDL roster data exists for ${start.teamId}.`);
	if (start.opponentTeamId && !data.teams[start.opponentTeamId]) throw new Error(`No local PDL roster data exists for ${start.opponentTeamId}.`);
	const team = Teams.import(start.teamExport);
	if (!team) throw new Error('Team export could not be parsed by Pokémon Showdown.');
	const errors = [
		...validatePdlTeam({ league: toLeague(data), teamId: start.teamId, team }),
		...(TeamValidator.get(PDL_FORMAT_ID).validateTeam(team) || []),
	];
	if (errors.length) throw new Error(errors.join('\n'));
	return team;
}

function spawnCollected(command: string, args: string[], cwd: string, onExit: () => void): ManagedProcess {
	const child = spawn(command, args, { cwd, stdio: 'pipe' });
	let stdout = '';
	let stderr = '';
	child.stdout.setEncoding('utf8');
	child.stderr.setEncoding('utf8');
	child.stdout.on('data', chunk => {
		stdout += chunk;
		if (stdout.length > 16384) stdout = stdout.slice(-8192);
	});
	child.stderr.on('data', chunk => {
		stderr += chunk;
		if (stderr.length > 16384) stderr = stderr.slice(-8192);
	});
	child.once('close', onExit);
	return { child, get stdout() { return stdout; }, get stderr() { return stderr; } };
}

function stop(processOutput: ManagedProcess | null): void {
	if (processOutput && !processOutput.child.killed && processOutput.child.exitCode === null) processOutput.child.kill('SIGTERM');
}

async function portIsOpen(port: number): Promise<boolean> {
	return await new Promise(resolvePromise => {
		const socket = connect({ host: '127.0.0.1', port });
		socket.once('connect', () => { socket.destroy(); resolvePromise(true); });
		socket.once('error', () => { socket.destroy(); resolvePromise(false); });
	});
}

async function startShowdown(): Promise<void> {
	if (await portIsOpen(SHOWDOWN_PORT)) {
		panelNotice = showdown ? 'Local Showdown is running.' : 'A local server is already using port 8000; the panel will use it without stopping it.';
		return;
	}
	const root = resolve(__dirname, '..', '..', '..');
	showdown = spawnCollected(process.execPath, ['pokemon-showdown', 'start', '--skip-build', '--no-security', String(SHOWDOWN_PORT)], root, (code, signal) => {
		if (showdown) {
			lastShowdownLog = `${showdown.stdout}\n${showdown.stderr}`.trim();
			lastShowdownExit = `code: ${code}, signal: ${signal}`;
		}
		showdown = null;
		panelNotice = `Panel-managed Showdown stopped${lastShowdownExit ? ` (${lastShowdownExit})` : ''}.`;
	});
	const timeoutLimit = IS_CLOUD_CONSTRAINED ? 35_000 : 25_000;
	const deadline = Date.now() + timeoutLimit;
	while (Date.now() < deadline) {
		if (await portIsOpen(SHOWDOWN_PORT)) {
			panelNotice = 'Local Showdown is running.';
			return;
		}
		if (showdown.child.exitCode !== null) {
			const err = showdown.stderr || showdown.stdout || 'No startup output was captured.';
			throw new Error(`Showdown exited:\n${err}`);
		}
		await new Promise(resolvePromise => setTimeout(resolvePromise, 100));
	}
	throw new Error(`Timed out starting local Showdown after ${timeoutLimit / 1000}s.`);
}

async function startBot(start: ControlStart): Promise<void> {
	const teamMode: 'random' | 'custom' = start.teamMode === 'random' ? 'random' : 'custom';
	const teamKey = start.teamId.toLowerCase();
	if (teamMode === 'random') {
		const data = belief();
		if (!data.teams[teamKey]) throw new Error(`No local PDL roster data exists for ${teamKey}.`);
		if (!getAllSampleTeams(teamKey).length) throw new Error(`No preset teams found for ${teamKey}.`);
	} else {
		validateBotTeam(start);
	}
	await startShowdown();

	const coachName = teamKey[0].toUpperCase() + teamKey.slice(1);
	const psUsername = `PDL ${coachName}`;

	// In cloud-constrained environments (e.g. Render 512MB RAM free tier),
	// keep at most 1 active bot running to prevent OOM kills.
	if (IS_CLOUD_CONSTRAINED) {
		for (const [key, b] of activeBots.entries()) {
			if (key !== teamKey) {
				stop(b.child);
				activeBots.delete(key);
				console.log(`[Cloud Memory Guard] Stopped ${b.username} to reserve memory for ${psUsername}`);
			}
		}
	}

	// Stop only this coach's prior bot if already running
	const existing = activeBots.get(teamKey);
	if (existing && existing.child.child.exitCode === null) {
		stop(existing.child);
		activeBots.delete(teamKey);
	}

	const venvPython = join(FOUL_ROOT, '.venv', 'bin', 'python');
	const python = process.env.PYTHON_BIN || (existsSync(venvPython) ? venvPython : 'python3');
	const teamPath = teamMode === 'random'
		? saveRandomBotTeamsDir(teamKey)
		: saveControlBotTeam(start.teamExport, teamKey);
	const searchTimeMs = IS_CLOUD_CONSTRAINED ? '300' : '1000';
	const searchThreads = IS_CLOUD_CONSTRAINED ? '1' : '2';
	// INFO is required because startup detection watches for "Waiting for a gen9pdls4 challenge".
	const logLevel = 'INFO';
	const hasSunCore = (exp: string) =>
		/sunny\s*day|drought/i.test(exp) && /ability:\s*(?:chlorophyll|solar\s*power)/i.test(exp);
	const useSunV2 = teamMode === 'random'
		? getAllSampleTeams(teamKey).some(hasSunCore)
		: hasSunCore(start.teamExport);
	const startedBot = spawnCollected(python, [
		'run.py', '--websocket-uri', `ws://127.0.0.1:${SHOWDOWN_PORT}/showdown/websocket`,
		'--ps-username', psUsername, '--bot-mode', 'accept_challenge', '--pokemon-format', PDL_FORMAT_ID,
		'--pdl-belief-data', BELIEF_PATH, '--pdl-team-id', teamKey, '--belief-engine', 'posterior',
		'--pdl-weather-eval', 'on',
		...(useSunV2 ? ['--pdl-sun-policy', 'sun-sequence-v2'] : []),
		'--belief-zero-policy', 'restore', '--team-name', teamPath,
		'--room-name', 'lobby',
		'--local-no-security', '--search-time-ms', searchTimeMs, '--search-threads', searchThreads,
		'--run-count', String(start.matches), '--log-level', logLevel,
		'--offline-runtime', '--search-engine', 'mcts', '--action-policy', 'argmax',
	], FOUL_ROOT, () => {
		if (activeBots.get(teamKey)?.child === startedBot) {
			activeBots.delete(teamKey);
			panelNotice = `${psUsername} stopped.`;
		}
	});

	activeBots.set(teamKey, {
		teamId: teamKey,
		username: psUsername,
		child: startedBot,
		matches: start.matches,
		teamExport: start.teamExport,
		mode: teamMode,
		startedAt: Date.now(),
	});

	const timeoutLimit = IS_CLOUD_CONSTRAINED ? 35_000 : 25_000;
	const deadline = Date.now() + timeoutLimit;
	while (Date.now() < deadline) {
		if (/Waiting for a gen9pdls4 challenge/.test(startedBot.stdout)) {
			panelNotice = `${psUsername} is online${teamMode === 'random' ? ' (random 10-team mode)' : ''} and waiting for challenges!`;
			return;
		}
		if (startedBot.child.exitCode !== null) throw new Error(formatProcessExit(startedBot));
		await new Promise(resolvePromise => setTimeout(resolvePromise, 100));
	}
	stop(startedBot);
	activeBots.delete(teamKey);
	throw new Error(`Timed out waiting for ${psUsername} to connect after ${timeoutLimit / 1000}s.`);
}

function stopBot(teamId?: string): void {
	if (teamId && teamId !== 'all') {
		const teamKey = teamId.toLowerCase();
		const existing = activeBots.get(teamKey);
		if (existing) {
			stop(existing.child);
			activeBots.delete(teamKey);
			panelNotice = `${existing.username} stopped.`;
		}
	} else {
		for (const [, b] of activeBots.entries()) {
			stop(b.child);
		}
		activeBots.clear();
		panelNotice = 'All PDL bots stopped.';
	}
}

async function startAllBots(matches = 100): Promise<void> {
	await startShowdown();
	if (IS_CLOUD_CONSTRAINED) {
		console.log('[Cloud Memory Guard] startAllBots skipped on 512MB cloud free tier. Operating in single-active-bot lazy mode.');
		const defaultSlug = 'connor';
		if (!activeBots.has(defaultSlug)) {
			const teamExport = getSampleTeam(defaultSlug, 1);
			await startBot({ teamId: defaultSlug, matches, teamExport, teamMode: 'random' });
		}
		panelNotice = `Cloud simulator running in memory-optimized single bot mode (${activeBots.get(defaultSlug)?.username || 'PDL Connor'}).`;
		return;
	}
	const coachSlugs = Object.keys(belief().teams);
	for (const slug of coachSlugs) {
		try {
			const existing = activeBots.get(slug);
			if (existing && existing.child.child.exitCode === null) continue;
			const teamExport = getSampleTeam(slug, 1);
			await startBot({ teamId: slug, matches, teamExport, teamMode: 'random' });
		} catch (err) {
			console.error(`Error starting bot for ${slug}:`, err);
		}
	}
	panelNotice = `All ${activeBots.size} PDL coach bots are online and ready!`;
}

async function status() {
	const runningPort = await portIsOpen(SHOWDOWN_PORT);
	const activeBotsSummary: Record<string, { username: string; running: boolean; matches: number; mode: 'random' | 'custom' }> = {};
	for (const [key, b] of activeBots.entries()) {
		if (b.child.child.exitCode === null) {
			activeBotsSummary[key] = {
				username: b.username,
				running: true,
				matches: b.matches,
				mode: b.mode,
			};
		}
	}
	const runningCount = Object.keys(activeBotsSummary).length;
	const anyBotRunning = runningCount > 0;
	const latestBot = Array.from(activeBots.values()).pop();
	const mem = process.memoryUsage();
	return {
		showdown: Boolean((showdown && showdown.child.exitCode === null) || runningPort),
		port8000: runningPort,
		bot: anyBotRunning,
		runningBotsCount: runningCount,
		activeBots: activeBotsSummary,
		cloudConstrained: IS_CLOUD_CONSTRAINED,
		memory: {
			rssMb: Math.round(mem.rss / 1024 / 1024),
			heapUsedMb: Math.round(mem.heapUsed / 1024 / 1024),
			heapTotalMb: Math.round(mem.heapTotal / 1024 / 1024),
		},
		notice: anyBotRunning
			? `${runningCount} PDL bot(s) online: ${Object.values(activeBotsSummary).map(b => b.username).join(', ')}`
			: panelNotice,
		clientUrl: buildControlClientUrl(),
		botLog: latestBot ? `${latestBot.child.stdout}${latestBot.child.stderr}`.slice(-2000) : '',
		showdownLog: (showdown ? `${showdown.stdout}${showdown.stderr}` : lastShowdownLog).slice(-2000),
		teams: Object.keys(belief().teams),
	};
}

async function body(request: IncomingMessage): Promise<unknown> {
	let raw = '';
	for await (const chunk of request) raw += chunk;
	return raw ? JSON.parse(raw) : {};
}

function respond(response: ServerResponse, statusCode: number, value: unknown): void {
	response.writeHead(statusCode, {
		'content-type': 'application/json; charset=utf-8',
		'cache-control': 'no-store',
		'access-control-allow-origin': '*',
		'access-control-allow-methods': 'GET, POST, OPTIONS',
		'access-control-allow-headers': 'Content-Type, Authorization',
	});
	response.end(`${JSON.stringify(value)}\n`);
}

export function renderControlPanelHtml(): string {
	return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>PDL Foul Play</title><style>
body{margin:0;background:#07111f;color:#e8f0ff;font:15px ui-sans-serif,system-ui,-apple-system,sans-serif}main{max-width:1050px;margin:36px auto;padding:0 20px}.card{background:#101e32;border:1px solid #263d5d;border-radius:14px;padding:22px;margin:16px 0}h1{margin:0 0 8px}p{color:#aac0db}label{display:block;font-weight:700;margin:14px 0 5px}select,input,textarea,button{box-sizing:border-box;width:100%;font:inherit;border-radius:8px;border:1px solid #3b5578;background:#0a1525;color:#eef5ff;padding:10px}textarea{height:330px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;line-height:1.35}button{width:auto;background:#4b83d5;border:0;font-weight:800;cursor:pointer;margin:12px 8px 0 0}button.stop{background:#a9434d}button.alt{background:#283e5d}.grid{display:grid;grid-template-columns:1fr 1fr;gap:14px}.status{padding:12px;border-radius:9px;background:#0b1728;white-space:pre-wrap}.ok{color:#8bdfa0}.off{color:#ffb3a8}pre{white-space:pre-wrap;max-height:180px;overflow:auto;color:#b9cbe3}@media(max-width:650px){.grid{grid-template-columns:1fr}}
</style></head><body><main><h1>PDL Foul Play</h1><p>Local-only control panel. It uses your supplied team export, a local PDL belief file, and the local Showdown server.</p><section class="card"><div id="state" class="status">Loading…</div><button class="alt" id="open">Open battle client</button><button class="alt" id="showdown">Start local Showdown</button><button class="stop" id="stop">Stop bot</button></section><section class="card"><div class="grid"><div><label for="team">Bot roster</label><select id="team"><option value="adam">Adam</option><option value="connor" selected>Connor</option><option value="steve">Steve</option><option value="jon">Jon</option><option value="greg">Greg</option><option value="jordan">Jordan</option><option value="zander">Zander</option><option value="nick">Nick</option></select></div><div><label for="opponent">Your roster</label><select id="opponent"><option value="adam" selected>Adam</option><option value="connor">Connor</option><option value="steve">Steve</option><option value="jon">Jon</option><option value="greg">Greg</option><option value="jordan">Jordan</option><option value="zander">Zander</option><option value="nick">Nick</option></select></div></div><label for="matches">Matches before the bot exits</label><input id="matches" type="number" min="1" max="1000" value="100"><label for="export">Bot’s exact Showdown team</label><textarea id="export" spellcheck="false" placeholder="Paste a complete six-Pokémon Showdown export here"></textarea><button class="alt" id="sample">Load selected sample</button><button id="start">Validate & start PDL Foul Play</button><pre id="log"></pre></section></main><script>
const $=id=>document.getElementById(id); async function api(path,method='GET',data){const r=await fetch(path,{method,headers:{'content-type':'application/json'},body:data?JSON.stringify(data):undefined});const j=await r.json();if(!r.ok)throw Error(j.error);return j} function show(s){$('state').innerHTML='<b class="'+(s.bot?'ok':'off')+'">Bot: '+(s.bot?'running':'stopped')+'</b> · <b class="'+(s.showdown?'ok':'off')+'">Panel Showdown: '+(s.showdown?'running':'not managed')+'</b>\\n'+s.notice;$('log').textContent=s.botLog||s.showdownLog||'';$('open').onclick=()=>window.open(s.clientUrl,'_blank')} async function refresh(){try{show(await api('/api/status'))}catch(e){$('state').textContent=e.message}} $('showdown').onclick=async()=>{try{show(await api('/api/showdown','POST'))}catch(e){alert(e.message);refresh()}}; $('stop').onclick=async()=>{try{show(await api('/api/stop','POST'))}catch(e){alert(e.message);refresh()}}; $('sample').onclick=async()=>{try{$('export').value=(await api('/api/sample?teamId='+encodeURIComponent($('team').value))).teamExport}catch(e){alert(e.message)}}; $('start').onclick=async()=>{try{show(await api('/api/start','POST',{teamId:$('team').value,opponentTeamId:$('opponent').value,matches:Number($('matches').value),teamExport:$('export').value}))}catch(e){alert(e.message);refresh()}}; refresh(); setInterval(refresh,1500);
</script></body></html>`;
}

function proxyToShowdown(request: IncomingMessage, response: ServerResponse): void {
	const proxyReq = httpRequest({
		host: '127.0.0.1',
		port: SHOWDOWN_PORT,
		path: request.url,
		method: request.method,
		headers: request.headers,
	}, (proxyRes) => {
		response.writeHead(proxyRes.statusCode || 200, proxyRes.headers);
		proxyRes.pipe(response);
	});
	proxyReq.on('error', () => {
		respond(response, 502, { error: 'Showdown server unreachable.' });
	});
	request.pipe(proxyReq);
}

async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
	try {
		if (request.method === 'OPTIONS') {
			response.writeHead(204, {
				'access-control-allow-origin': '*',
				'access-control-allow-methods': 'GET, POST, OPTIONS',
				'access-control-allow-headers': 'Content-Type, Authorization',
			});
			response.end();
			return;
		}
		if (request.method === 'GET' && request.url === '/') {
			response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); response.end(renderControlPanelHtml()); return;
		}
		if (request.method === 'GET' && request.url === '/api/status') { respond(response, 200, await status()); return; }
		if (request.method === 'GET' && request.url?.startsWith('/api/sample?')) {
			const u = new URL(request.url, 'http://127.0.0.1');
			const teamId = u.searchParams.get('teamId') || '';
			const variationIndex = Number(u.searchParams.get('variation')) || 1;
			try {
				const teamExport = getSampleTeam(teamId, variationIndex);
				respond(response, 200, { teamExport });
			} catch (err: unknown) {
				const message = err instanceof Error ? err.message : String(err);
				respond(response, 404, { error: message });
			}
			return;
		}
		if (request.method === 'GET' && request.url?.startsWith('/api/variations')) {
			const u = new URL(request.url, 'http://127.0.0.1');
			const teamId = (u.searchParams.get('teamId') || '').toLowerCase().trim();
			const catalogPath = join(SAMPLES_DIR, 'pdl-all-coaches-10teams.json');
			if (existsSync(catalogPath)) {
				try {
					const catalog = JSON.parse(readFileSync(catalogPath, 'utf8'));
					if (teamId && catalog[teamId]) {
						respond(response, 200, { teamId, variations: catalog[teamId] });
						return;
					}
					respond(response, 200, { variations: catalog });
					return;
				} catch (err: unknown) {
					const message = err instanceof Error ? err.message : String(err);
					respond(response, 500, { error: message });
					return;
				}
			}
			respond(response, 404, { error: 'No variations catalog found' });
			return;
		}
		if (request.method === 'POST' && request.url === '/api/showdown') { await startShowdown(); respond(response, 200, await status()); return; }
		if (request.method === 'POST' && request.url === '/api/start-all') { await startAllBots(); respond(response, 200, await status()); return; }
		if (request.method === 'POST' && request.url === '/api/start') {
			const input = await body(request) as ControlStartInput;
			if (input.teamId === 'all') {
				await startAllBots(Number(input.matches) || 100);
			} else {
				await startBot(parseControlStart(input));
			}
			respond(response, 200, await status());
			return;
		}
		if (request.method === 'POST' && request.url === '/api/stop') {
			const payload = await body(request) as { teamId?: string };
			stopBot(payload?.teamId);
			respond(response, 200, await status());
			return;
		}
		if (request.url?.startsWith('/showdown') || request.url?.startsWith('/action.php')) {
			proxyToShowdown(request, response);
			return;
		}
		respond(response, 404, { error: 'Not found.' });
	} catch (error) { respond(response, 400, { error: error instanceof Error ? error.message : String(error) }); }
}

if (require.main === module) {
	const server = createServer((request, response) => { void handle(request, response); });
	server.on('upgrade', (req, socket, head) => {
		const showdownSocket = connect(SHOWDOWN_PORT, '127.0.0.1', () => {
			showdownSocket.write(`${req.method} ${req.url} HTTP/${req.httpVersion}\r\n`);
			for (let i = 0; i < req.rawHeaders.length; i += 2) {
				showdownSocket.write(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}\r\n`);
			}
			showdownSocket.write('\r\n');
			if (head && head.length) showdownSocket.write(head);
			socket.pipe(showdownSocket).pipe(socket);
		});
		showdownSocket.on('error', () => socket.destroy());
		socket.on('error', () => showdownSocket.destroy());
	});
	const bindHost = process.env.BIND_HOST || '0.0.0.0';
	server.listen(PANEL_PORT, bindHost, () => {
		process.stdout.write(`PDL Foul Play control panel: http://${bindHost}:${PANEL_PORT}\n`);
		if (IS_CLOUD_CONSTRAINED) {
			console.log('[Control Panel] Cloud constrained environment detected (512MB RAM ceiling). Pre-warming single default bot (Connor)...');
			const defaultSlug = 'connor';
			try {
				const teamExport = getSampleTeam(defaultSlug, 1);
				void startBot({ teamId: defaultSlug, matches: 100, teamExport, teamMode: 'random' }).catch(err =>
					console.error(`Failed to pre-warm default bot ${defaultSlug}:`, err)
				);
			} catch (err) {
				console.error('Failed to load default sample team:', err);
			}
		} else {
			void startAllBots().catch(err => console.error('Failed to start all bots on boot:', err));
		}
	});
	process.once('SIGINT', () => { stopBot(); stop(showdown); server.close(); });
	process.once('SIGTERM', () => { stopBot(); stop(showdown); server.close(); });
}
