/**
 * ClipKosh — local setup helper.
 *
 * Brings a bare localhost up to parity with Render by installing the same
 * external tools the production build provides:
 *   - yt-dlp   (YouTube + Instagram fallback extractor)
 *   - ffmpeg   (DASH audio/video merge + MP3 transcode) via imageio-ffmpeg
 *   - Puppeteer Chrome (Facebook/Instagram browser fallback) — optional
 *
 * Usage:  cd server && npm run setup-local
 * (Requires Python + pip on PATH; on Windows you may need `py -m pip`.)
 */

const { execFile } = require("child_process");

const PY = process.env.PYTHON || (process.platform === "win32" ? "python" : "python3");

function run(cmd, args) {
  return new Promise((resolve) => {
    console.log(`\n==> ${cmd} ${args.join(" ")}`);
    execFile(cmd, args, { timeout: 600000 }, (err, stdout, stderr) => {
      if (stdout) console.log(String(stdout).trim());
      if (stderr && !err) console.warn(String(stderr).trim());
      if (err) console.warn(`  (${cmd} failed: ${err.message})`);
      resolve(!err);
    });
  });
}

async function main() {
  console.log("ClipKosh local setup — installing yt-dlp + ffmpeg (via pip).");
  await run(PY, ["-m", "pip", "install", "-q", "-U", "yt-dlp", "imageio-ffmpeg"]);

  // Optional but recommended: Chrome for the Facebook/Instagram browser fallback.
  console.log("\n==> Optional: Puppeteer Chrome (for Facebook browser extraction)");
  await run("npx", ["puppeteer", "browsers", "install", "chrome"]);

  console.log("\nDone. Verify with:");
  console.log("  yt-dlp --version");
  console.log('  python -c "import imageio_ffmpeg as i; print(i.get_ffmpeg_exe())"');
  console.log("\nThen start the app:  npm start   (open http://localhost:3000)");
}

main();
