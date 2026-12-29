# Ultimate Image Resizer Pro

A free image resizer that runs in the browser. No upload, no account, and no server.

Live app: https://moshahaly.github.io/Image-resizer/

## What it does

- Resizes images by width, height, a preset size, or keeps the original size.
- Crops a photo with a drag box, or with the "Square" button.
- Converts between JPEG, PNG and WebP.
- Lowers the quality until each file fits a target size in KB.
- Fixes the orientation of phone photos.
- Processes many images at once and gives a ZIP, or saves one image from its card.
- Works offline after the first visit. It can be installed as an app.

The images stay on the device. The app uses the browser Canvas API and the vendored JSZip library.

## Run it on your computer

The files are plain HTML, CSS and JavaScript. Serve the folder with any static server:

```sh
python3 -m http.server 8000
```

Then open <http://localhost:8000>. A file server is needed: the service worker and the manifest do not work from `file://`.

## Tests

The tests use Playwright and Chromium:

```sh
npm install
npx playwright install chromium
npm test
```

They cover the rotated phone photo, the batch ZIP, the crop box, the target file size, the per-card save button and the saved settings. The test images in `tests/fixtures/` are made by `tests/make-fixtures.py`.

## Files

| File | Purpose |
| --- | --- |
| `index.html` | Page markup |
| `styles.css` | All styles, light and dark |
| `app.js` | All app logic |
| `sw.js` | Service worker for offline use |
| `manifest.json` | App install data |
| `fallback.html` | Page for a first visit without network |
| `vendor/jszip.min.js` | ZIP library, version 3.10.1 |

## License

MIT. See [LICENSE](LICENSE).
