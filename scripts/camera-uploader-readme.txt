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
