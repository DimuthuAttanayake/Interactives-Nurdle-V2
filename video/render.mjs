// Renders part of the scrolly to a vertical (9:16) video for Instagram / TikTok.
//
// It drives the real built page in a headless browser, steps the scroll
// position one frame at a time, screenshots each step, then hands the frames
// to ffmpeg. Nothing about the site is changed to make this work.
//
// Why the frames come out clean: the stage smooths scrolling with
// `cur += (target - cur) * 0.09` and jitters each pellet by ~1.3px on a clock,
// so a naive capture would lag behind the scroll and shimmer between frames.
// Under `prefers-reduced-motion: reduce` the component sets `cur = target`
// and drops the jitter to zero, which makes every frame a pure function of
// scroll position — deterministic, and smooth at any frame rate.
//
//   node video/render.mjs                    # captions burned in
//   node video/render.mjs --clean            # no text, for your own captions
//   node video/render.mjs --seconds 24       # shorter
//   node video/render.mjs --prores           # ProRes 422 HQ instead of H.264
//
// Needs: ffmpeg on PATH, and `npx playwright install chromium` once.

import { chromium } from 'playwright';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { readFile, mkdir, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BUILD = path.join(ROOT, 'build');
const OUT = path.join(ROOT, 'video', 'out');
const FRAMES = path.join(ROOT, 'video', '.frames');

// ---- options ---------------------------------------------------------------

const argv = process.argv.slice(2);
const flag = (name) => argv.includes(`--${name}`);
const opt = (name, fallback) => {
	const i = argv.indexOf(`--${name}`);
	return i === -1 ? fallback : argv[i + 1];
};

const CLEAN = flag('clean');
const PRORES = flag('prores');
const SECONDS = Number(opt('seconds', 36));
const FPS = Number(opt('fps', 30));

// The value-chain stretch: beat '00' (products) through '05.2' (shipping
// accident), in the stage's own 0..1 scroll progress. Past 0.40 the ocean
// beats start, and after those the globe.
const P_START = 0;
const P_END = 0.412;

// 9:16. Captured at half these numbers with a 2x device pixel ratio, so the
// page lays itself out as a phone (its mobile breakpoint is 640px) instead of
// as a very tall desktop window.
const W = 1080;
const H = 1920;

const FRAME_COUNT = Math.round(SECONDS * FPS);
const TAIL = Math.round(FPS * 1.2); // held on the last beat, room to cut on

// ---- a static server for build/ --------------------------------------------

const MIME = {
	'.html': 'text/html',
	'.js': 'text/javascript',
	'.css': 'text/css',
	'.json': 'application/json',
	'.jpg': 'image/jpeg',
	'.png': 'image/png',
	'.svg': 'image/svg+xml',
	'.woff2': 'font/woff2'
};

function serve(dir) {
	const server = createServer(async (req, res) => {
		try {
			const url = decodeURIComponent(req.url.split('?')[0]);
			let file = path.join(dir, url === '/' ? 'index.html' : url);
			if (!existsSync(file) || (await readFile(file).catch(() => null)) === null) {
				file = path.join(dir, 'index.html');
			}
			const body = await readFile(file);
			res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] ?? 'application/octet-stream' });
			res.end(body);
		} catch {
			res.writeHead(404).end('not found');
		}
	});
	return new Promise((resolve) => {
		server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
	});
}

// ---- render ----------------------------------------------------------------

if (!existsSync(BUILD)) {
	console.error('No build/ folder. Run `npm run build` first.');
	process.exit(1);
}

await rm(FRAMES, { recursive: true, force: true });
await mkdir(FRAMES, { recursive: true });
await mkdir(OUT, { recursive: true });

const { server, port } = await serve(BUILD);
console.log(`serving build/ on :${port}`);

const browser = await chromium.launch();
const page = await browser.newPage({
	viewport: { width: W / 2, height: H / 2 },
	deviceScaleFactor: 2,
	// the whole reason the frames are stable — see the note at the top
	reducedMotion: 'reduce'
});

await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'networkidle' });
await page.evaluate(() => document.fonts.ready);

// The reading progress bar and the scroll cue are web furniture, not part of
// the story. In clean mode the beat captions go too, leaving a bare plate to
// caption yourself in the edit.
await page.addStyleTag({
	content: `
		.progress, .scroll-cue { display: none !important; }
		${CLEAN ? '.step__card { opacity: 0 !important; }' : ''}
	`
});

// Where the sticky section sits in the document, and how far it scrolls.
const geom = await page.evaluate(() => {
	const el = document.querySelector('.story');
	const top = el.getBoundingClientRect().top + window.scrollY;
	return { top, span: el.offsetHeight - window.innerHeight };
});

console.log(`${FRAME_COUNT} frames + ${TAIL} held, ${W}x${H} @ ${FPS}fps${CLEAN ? ' (clean)' : ''}`);

const pad = (n) => String(n).padStart(5, '0');
let written = 0;

for (let i = 0; i < FRAME_COUNT; i++) {
	const p = P_START + (P_END - P_START) * (i / (FRAME_COUNT - 1));
	const y = geom.top + p * geom.span;

	await page.evaluate((y) => window.scrollTo(0, y), y);
	// two frames: one for the scroll handler to set `target`, one for the draw
	// loop to paint it. With reduced motion there is no easing to wait out.
	await page.evaluate(
		() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
	);

	await page.screenshot({ path: path.join(FRAMES, `f${pad(written++)}.png`) });

	if (i % 60 === 0) process.stdout.write(`  ${i}/${FRAME_COUNT}\r`);
}

// hold the last beat
const last = await readFile(path.join(FRAMES, `f${pad(written - 1)}.png`));
const { writeFile } = await import('node:fs/promises');
for (let i = 0; i < TAIL; i++) {
	await writeFile(path.join(FRAMES, `f${pad(written++)}.png`), last);
}

await browser.close();
server.close();
console.log(`\ncaptured ${written} frames`);

// ---- encode ----------------------------------------------------------------

const name = `nurdle-value-chain${CLEAN ? '-clean' : ''}`;
const file = path.join(OUT, `${name}.${PRORES ? 'mov' : 'mp4'}`);

const codec = PRORES
	? ['-c:v', 'prores_ks', '-profile:v', '3', '-pix_fmt', 'yuv422p10le']
	: // CRF 16 is visually lossless and still re-encodes cleanly in CapCut or
		// Premiere; yuv420p is what every editor and phone will accept.
		['-c:v', 'libx264', '-crf', '16', '-preset', 'slow', '-pix_fmt', 'yuv420p'];

await new Promise((resolve, reject) => {
	const ff = spawn(
		'ffmpeg',
		[
			'-y',
			'-framerate', String(FPS),
			'-i', path.join(FRAMES, 'f%05d.png'),
			...codec,
			'-movflags', '+faststart',
			file
		],
		{ stdio: ['ignore', 'ignore', 'inherit'] }
	);
	ff.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg exited ${code}`))));
});

await rm(FRAMES, { recursive: true, force: true });
console.log(`\n→ ${path.relative(ROOT, file)}`);
