PicCatchy Camera Uploader
=========================
1. Install Node.js 20.9+ from https://nodejs.org/ (a current supported LTS is recommended).
2. Extract the ZIP to a new folder on your camera computer. Open PowerShell or Terminal inside it.
3. Open PicCatchy > Connect camera. Select the model, destination event, and connection method.
4. For FTP or optional smart compression, run `npm ci` once. This package uses plain FTP on a trusted private LAN; never forward FTP ports to the internet.
5. Use Settings > Camera uploader to create or reuse a token. It is a secret. Don't share your terminal or paste the token into support messages.
6. Copy the command from the wizard. Replace YOUR_UPLOADER_TOKEN and C:/CameraPhotos with your real dedicated event folder (when applicable). Never point a new event at an old event's photo folder.
7. Keep the uploader and any manufacturer tether software running. Transfer a new JPEG; verify the receipt in the wizard. Keep originals on your camera when possible.
8. Ctrl+C stops the uploader. Revoking the token in the website prevents further authenticated uploads. A saved setup is not a live camera status.
9. Camera models, firmware, and connection mode vary. Use the manufacturer documentation; no physical-camera certification is implied.

Security update: use this new uploader ZIP instead of an old extracted copy. The bundled FTP runtime no longer uses ip or uuid packages.

Optional smart compression: install Node.js 20.9+ and run npm ci, then append --compress to the copied folder-watcher or FTP bridge command. Only delivery copies are compressed (up to 1600 pixels); original camera files stay untouched. The guest 'original' then means the uploaded delivery copy. Start the uploader before shooting; it retries transient network outages and reads pending files from the same dedicated folder after reconnection. Keep the recovery state files and do not reuse event folders.

Windows graphical uploader (64-bit): extract ZIP, run PicCatchyConnect.exe. Existing Node.js 20.9+ is detected; if absent, use the app's official installer download. In web Settings > Camera uploader, select an event and create a token, click Copy pairing for PicCatchy Connect, then Paste website pairing in the app. This is a private token; the app clears the pairing clipboard on import and does not store it in a plaintext file. Choose the dedicated event folder and Start live upload. High quality keeps original bytes whenever the server/plan permits, otherwise adapts JPEG quality and dimensions. Original rejects oversized files; Smart targets smaller delivery copies. Set Sony Save Image Size: Original, JPEG Fine/Extra Fine, not 2M; HEIF/RAW are not currently accepted. No camera originals are changed. Windows compression runtime is included; Mac and FTP CLI use npm ci when needed. The executable is unsigned and may trigger Windows warnings. Supported cameras must produce compatible images in a laptop folder; direct hardware support varies.

Desktop recovery: Connect prevents simultaneous watchers sharing the same recovery directory and refuses to reuse a folder for a different event or gallery function. Originals and pending files remain in place on stop or revocation. Use a fresh dedicated folder for every event. Original source cap: 25 MB; High/Smart can process source files up to 64 MB (subject to pixel and delivery limits). Linked folders are excluded to protect other files.
