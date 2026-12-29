(() => {
    'use strict';

    const VALID_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/bmp', 'image/heic', 'image/heif'];
    const HEIC_TYPES = ['image/heic', 'image/heif', 'image/heic-sequence', 'image/heif-sequence', 'image/avif'];
    const MAX_SIDE = 20000;
    const MAX_FILES = 60;
    const MAX_FILE_BYTES = 100 * 1024 * 1024;
    const HEAVY_BATCH_BYTES = 200 * 1024 * 1024;
    const SETTINGS_KEY = 'image-resizer-settings';
    const CROP_STAGE_SIDE = 900;

    // Ready-made sizes. A null height keeps the aspect ratio of the photo.
    const PRESETS = {
        'ig-post': { width: 1080, height: 1080 },
        'ig-story': { width: 1080, height: 1920 },
        'profile': { width: 500, height: 500 },
        'passport': { width: 413, height: 531 },
        'email': { width: 1200, height: null },
        'hd': { width: 1920, height: 1080 }
    };

    // EXIF orientation to canvas transform. Each matrix is [a, b, c, d, e, f].
    const ORIENTATION_MATRIX = {
        1: [1, 0, 0, 1, 0, 0],
        2: [-1, 0, 0, 1, 1, 0],
        3: [-1, 0, 0, -1, 1, 1],
        4: [1, 0, 0, -1, 0, 1],
        5: [0, 1, 1, 0, 0, 0],
        6: [0, 1, -1, 0, 1, 0],
        7: [0, -1, -1, 0, 1, 1],
        8: [0, -1, 1, 0, 0, 1]
    };

    const $ = (id) => document.getElementById(id);

    function formatBytes(bytes) {
        if (!Number.isFinite(bytes) || bytes < 0) return '--';
        if (bytes < 1024) return `${bytes} B`;
        const units = ['KB', 'MB', 'GB'];
        let value = bytes / 1024;
        let index = 0;
        while (value >= 1024 && index < units.length - 1) {
            value /= 1024;
            index += 1;
        }
        return `${value >= 100 ? Math.round(value) : value.toFixed(1)} ${units[index]}`;
    }

    function splitName(name) {
        const dot = name.lastIndexOf('.');
        if (dot <= 0) return { base: name, ext: '' };
        return { base: name.slice(0, dot), ext: name.slice(dot + 1).toLowerCase() };
    }

    function isHeic(file) {
        if (HEIC_TYPES.includes(file.type)) return true;
        const ext = splitName(file.name).ext;
        return ext === 'heic' || ext === 'heif' || ext === 'avif';
    }

    function cleanPrefix(value) {
        return value
            .replace(/[\\/:*?"<>|]+/g, '-')
            .replace(/\s+/g, '-')
            .replace(/^-+|-+$/g, '')
            .slice(0, 60);
    }

    function makeElement(tag, className, text) {
        const node = document.createElement(tag);
        if (className) node.className = className;
        if (text !== undefined) node.textContent = text;
        return node;
    }

    function clampSide(value) {
        if (!Number.isFinite(value) || value < 1) return null;
        return Math.min(MAX_SIDE, Math.round(value));
    }

    // ---------- EXIF orientation ----------

    function readExifOrientation(head, tiff) {
        if (tiff + 8 > head.byteLength) return 0;

        const little = head.getUint16(tiff) === 0x4949;
        const get16 = (pos) => head.getUint16(pos, little);
        const get32 = (pos) => head.getUint32(pos, little);

        if (get16(tiff + 2) !== 42) return 0;

        const ifd = tiff + get32(tiff + 4);
        if (ifd + 2 > head.byteLength) return 0;

        const count = get16(ifd);
        for (let i = 0; i < count; i += 1) {
            const entry = ifd + 2 + i * 12;
            if (entry + 12 > head.byteLength) return 0;
            if (get16(entry) === 0x0112) {
                const value = get16(entry + 8);
                return value >= 1 && value <= 8 ? value : 0;
            }
        }
        return 0;
    }

    function isStartOfFrame(marker) {
        return marker >= 0xffc0 && marker <= 0xffcf &&
            marker !== 0xffc4 && marker !== 0xffc8 && marker !== 0xffcc;
    }

    // Read the EXIF orientation and the stored pixel size from a JPEG header.
    // The stored size shows if the browser already turned the photo while it decoded it.
    async function readJpegInfo(file) {
        const info = { orientation: 1, width: 0, height: 0 };
        if (file.type !== 'image/jpeg') return info;

        try {
            const head = new DataView(await file.slice(0, 256 * 1024).arrayBuffer());
            if (head.byteLength < 4 || head.getUint16(0) !== 0xffd8) return info;

            let offset = 2;
            while (offset + 4 <= head.byteLength) {
                const marker = head.getUint16(offset);
                if ((marker & 0xff00) !== 0xff00) return info;
                if (marker === 0xffda || marker === 0xffd9) return info;

                const size = head.getUint16(offset + 2);
                if (size < 2) return info;

                if (isStartOfFrame(marker) && offset + 9 <= head.byteLength) {
                    info.height = head.getUint16(offset + 5);
                    info.width = head.getUint16(offset + 7);
                    return info;
                }

                if (marker === 0xffe1 && offset + 10 < head.byteLength) {
                    if (head.getUint32(offset + 4) === 0x45786966) {
                        info.orientation = readExifOrientation(head, offset + 10) || 1;
                    }
                }

                offset += 2 + size;
            }
        } catch (error) {
            console.warn('Could not read the JPEG header.', error);
        }

        return info;
    }

    // ---------- Image work ----------

    function loadImageElement(file) {
        return new Promise((resolve, reject) => {
            const url = URL.createObjectURL(file);
            const img = new Image();
            img.onload = () => {
                URL.revokeObjectURL(url);
                resolve({ source: img, width: img.naturalWidth, height: img.naturalHeight });
            };
            img.onerror = () => {
                URL.revokeObjectURL(url);
                reject(new Error(`Could not open ${file.name}.`));
            };
            img.src = url;
        });
    }

    async function decodeImage(file) {
        if (typeof createImageBitmap === 'function') {
            try {
                const bitmap = await createImageBitmap(file, { imageOrientation: 'none' });
                return { source: bitmap, width: bitmap.width, height: bitmap.height, close: true };
            } catch (error) {
                // Some formats, for example BMP, can fail here. Fall back to an image element.
            }
        }
        const loaded = await loadImageElement(file);
        // The browser already applies the EXIF rotation to image elements.
        return { ...loaded, close: false };
    }

    // Work out the upright (turned) size of a decoded image and the turn to apply.
    function workOutOrientation(info, decoded) {
        // Some browsers turn the photo while they decode it, even when asked not to.
        // A swapped size means the pixels are already in the right direction.
        const turnedByBrowser = info.orientation >= 5 &&
            info.width > 0 && info.height > 0 &&
            decoded.width === info.height && decoded.height === info.width;
        const orientation = turnedByBrowser ? 1 : info.orientation;
        const swapsSides = orientation >= 5;
        return {
            orientation,
            width: swapsSides ? decoded.height : decoded.width,
            height: swapsSides ? decoded.width : decoded.height
        };
    }

    // Draw a decoded image upright, at full size or smaller, on a new canvas.
    async function renderUpright(file, maxSide) {
        const [info, decoded] = await Promise.all([readJpegInfo(file), decodeImage(file)]);
        try {
            const upright = workOutOrientation(info, decoded);
            const scale = maxSide ? Math.min(1, maxSide / Math.max(upright.width, upright.height)) : 1;
            const width = Math.max(1, Math.round(upright.width * scale));
            const height = Math.max(1, Math.round(upright.height * scale));

            const canvas = document.createElement('canvas');
            canvas.width = width;
            canvas.height = height;
            const ctx = canvas.getContext('2d');
            if (!ctx) throw new Error('This browser cannot draw images.');

            ctx.imageSmoothingEnabled = true;
            ctx.imageSmoothingQuality = 'high';

            const matrix = ORIENTATION_MATRIX[upright.orientation] || ORIENTATION_MATRIX[1];
            setOrientationTransform(ctx, matrix, decoded.width, decoded.height, width, height);
            ctx.drawImage(decoded.source, 0, 0);

            return { canvas, scale, sourceWidth: upright.width, sourceHeight: upright.height };
        } finally {
            if (decoded.close && decoded.source.close) decoded.source.close();
        }
    }

    function calculateDimensions(originalWidth, originalHeight, targetWidth, targetHeight, keepRatio) {
        let width = targetWidth || originalWidth;
        let height = targetHeight || originalHeight;

        if (targetWidth && !targetHeight) {
            height = Math.round((targetWidth * originalHeight) / originalWidth);
        } else if (!targetWidth && targetHeight) {
            width = Math.round((targetHeight * originalWidth) / originalHeight);
        } else if (targetWidth && targetHeight && keepRatio) {
            const scale = Math.min(targetWidth / originalWidth, targetHeight / originalHeight);
            width = Math.round(originalWidth * scale);
            height = Math.round(originalHeight * scale);
        }

        return { width: Math.max(1, width), height: Math.max(1, height) };
    }

    function canvasToBlob(canvas, mimeType, quality) {
        return new Promise((resolve, reject) => {
            canvas.toBlob((blob) => {
                if (blob) resolve(blob);
                else reject(new Error('The browser could not create the image file.'));
            }, mimeType, quality);
        });
    }

    // Map the source pixels so that the canvas shows the rotated and flipped result.
    // matrix values work in a 0..1 box. Scale x by the target width and y by the target height.
    function setOrientationTransform(ctx, matrix, sourceWidth, sourceHeight, targetWidth, targetHeight) {
        ctx.setTransform(
            matrix[0] * (targetWidth / sourceWidth),
            matrix[1] * (targetHeight / sourceWidth),
            matrix[2] * (targetWidth / sourceHeight),
            matrix[3] * (targetHeight / sourceHeight),
            matrix[4] * targetWidth,
            matrix[5] * targetHeight
        );
    }

    function resolveOutput(file, outputFormat) {
        if (outputFormat === 'image/jpeg') return { mimeType: 'image/jpeg', extension: 'jpg' };
        if (outputFormat === 'image/png') return { mimeType: 'image/png', extension: 'png' };
        if (outputFormat === 'image/webp') return { mimeType: 'image/webp', extension: 'webp' };

        const supported = ['image/jpeg', 'image/png', 'image/webp'];
        const mimeType = supported.includes(file.type) ? file.type : 'image/png';
        return {
            mimeType,
            extension: mimeType === 'image/jpeg' ? 'jpg' : mimeType.split('/')[1]
        };
    }

    function supportsWebP() {
        try {
            const canvas = document.createElement('canvas');
            canvas.width = 1;
            canvas.height = 1;
            return canvas.toDataURL('image/webp').startsWith('data:image/webp');
        } catch (error) {
            return false;
        }
    }

    // Make the file smaller than the target when that is possible.
    async function encodeCanvas(canvas, output, quality, targetBytes) {
        const usesQuality = ['image/jpeg', 'image/webp'].includes(output.mimeType);
        let blob = await canvasToBlob(canvas, output.mimeType, usesQuality ? quality : undefined);

        if (usesQuality && targetBytes && blob.size > targetBytes) {
            let best = blob;
            let level = quality;
            for (let step = 0; step < 8 && best.size > targetBytes; step += 1) {
                level = Math.round((level - 0.1) * 100) / 100;
                if (level < 0.2) {
                    level = 0.2;
                }
                const attempt = await canvasToBlob(canvas, output.mimeType, level);
                if (attempt.size < best.size) {
                    best = attempt;
                }
                if (level <= 0.2) break;
            }
            blob = best;
        }

        let extension = output.extension;
        if (blob.type && blob.type !== output.mimeType) {
            extension = blob.type === 'image/jpeg' ? 'jpg' : blob.type.split('/')[1];
        }

        return { blob, extension };
    }

    class ImageProcessor {
        constructor() {
            this.files = [];
            this.zipBlob = null;
            this.processing = false;
        }

        addFiles(fileList) {
            const accepted = [];
            const rejected = [];
            const heic = [];
            let duplicates = 0;
            let tooLarge = 0;
            let overLimit = 0;

            for (const file of Array.from(fileList)) {
                if (this.files.length + accepted.length >= MAX_FILES) {
                    overLimit += 1;
                    continue;
                }
                if (isHeic(file)) {
                    heic.push(file.name);
                    continue;
                }
                if (!VALID_TYPES.includes(file.type)) {
                    rejected.push(file.name);
                    continue;
                }
                if (file.size > MAX_FILE_BYTES) {
                    tooLarge += 1;
                    continue;
                }
                const exists = this.files.some((entry) =>
                    entry.file.name === file.name &&
                    entry.file.size === file.size &&
                    entry.file.lastModified === file.lastModified
                );
                if (exists) {
                    duplicates += 1;
                    continue;
                }
                accepted.push({
                    id: `${Date.now()}-${Math.random().toString(36).slice(2)}`,
                    file,
                    url: URL.createObjectURL(file),
                    width: 0,
                    height: 0,
                    crop: null,
                    result: null
                });
            }

            this.files.push(...accepted);
            if (accepted.length) this.zipBlob = null;
            return { accepted, rejected, duplicates, heic, tooLarge, overLimit };
        }

        removeFile(id) {
            const entry = this.files.find((item) => item.id === id);
            if (!entry) return;
            URL.revokeObjectURL(entry.url);
            this.files = this.files.filter((item) => item.id !== id);
            this.zipBlob = null;
        }

        clear() {
            this.files.forEach((entry) => URL.revokeObjectURL(entry.url));
            this.files = [];
            this.zipBlob = null;
        }

        resetResults() {
            this.files.forEach((entry) => { entry.result = null; });
            this.zipBlob = null;
        }

        async processFile(file, options, crop) {
            const { targetWidth, targetHeight, quality, outputFormat, keepRatio, targetBytes } = options;
            const output = resolveOutput(file, outputFormat);

            // With a crop, first draw the photo upright, then cut the box out of it.
            if (crop) {
                const upright = await renderUpright(file, null);
                const box = {
                    x: Math.min(Math.max(0, Math.round(crop.x)), upright.sourceWidth - 1),
                    y: Math.min(Math.max(0, Math.round(crop.y)), upright.sourceHeight - 1)
                };
                box.width = Math.min(Math.round(crop.width), upright.sourceWidth - box.x);
                box.height = Math.min(Math.round(crop.height), upright.sourceHeight - box.y);

                const { width, height } = calculateDimensions(
                    box.width, box.height, targetWidth, targetHeight, keepRatio
                );
                const canvas = makeCanvas(width, height);
                canvas.getContext('2d').drawImage(
                    upright.canvas,
                    box.x, box.y, box.width, box.height,
                    0, 0, width, height
                );
                const encoded = await encodeCanvas(canvas, output, quality, targetBytes);
                return { ...encoded, width, height };
            }

            const [info, decoded] = await Promise.all([
                readJpegInfo(file),
                decodeImage(file)
            ]);

            try {
                const upright = workOutOrientation(info, decoded);
                const { width, height } = calculateDimensions(
                    upright.width,
                    upright.height,
                    targetWidth,
                    targetHeight,
                    keepRatio
                );

                const canvas = makeCanvas(width, height);
                const ctx = canvas.getContext('2d');
                ctx.imageSmoothingEnabled = true;
                ctx.imageSmoothingQuality = 'high';

                const matrix = ORIENTATION_MATRIX[upright.orientation] || ORIENTATION_MATRIX[1];
                setOrientationTransform(ctx, matrix, decoded.width, decoded.height, width, height);
                ctx.drawImage(decoded.source, 0, 0);

                const encoded = await encodeCanvas(canvas, output, quality, targetBytes);
                return { ...encoded, width, height };
            } finally {
                if (decoded.close && decoded.source.close) decoded.source.close();
            }
        }

        async processAll(options, onProgress) {
            if (this.processing || !this.files.length) return null;

            this.processing = true;
            this.resetResults();

            const zip = new JSZip();
            const prefix = options.filenamePrefix || 'resized';
            const total = this.files.length;
            let done = 0;

            try {
                for (const [index, entry] of this.files.entries()) {
                    if (onProgress && onProgress({ index: index + 1, total, name: entry.file.name })) {
                        // Let the browser repaint before the next image.
                        await new Promise((resolve) => setTimeout(resolve, 0));
                    }

                    const result = await this.processFile(entry.file, options, entry.crop);
                    const filename = `${prefix}-${index + 1}.${result.extension}`;

                    entry.result = {
                        blob: result.blob,
                        filename,
                        size: result.blob.size,
                        width: result.width,
                        height: result.height
                    };
                    zip.file(filename, result.blob);
                    done += 1;
                }

                if (done === 0) throw new Error('No image could be processed.');

                const blob = await zip.generateAsync(
                    { type: 'blob', compression: 'STORE' },
                    (meta) => {
                        if (onProgress) {
                            onProgress({
                                phase: 'zip',
                                percent: meta.percent,
                                total,
                                done
                            });
                        }
                    }
                );

                this.zipBlob = blob;
                return blob;
            } finally {
                this.processing = false;
            }
        }
    }

    function makeCanvas(width, height) {
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        if (!ctx) throw new Error('This browser cannot draw images.');
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        return canvas;
    }

    // ---------- Toast messages ----------

    const toastArea = $('toasts');

    function showToast(message, type = 'info', action = null) {
        const toast = makeElement('div', `toast ${type}`, message);
        toast.setAttribute('role', type === 'error' ? 'alert' : 'status');

        if (action) {
            const button = makeElement('button', 'toast-action', action.label);
            button.type = 'button';
            button.addEventListener('click', () => {
                action.run();
                toast.remove();
            });
            toast.appendChild(button);
        }

        toastArea.appendChild(toast);
        requestAnimationFrame(() => toast.classList.add('is-visible'));

        const life = action ? 8000 : (type === 'error' ? 6000 : 4000);
        setTimeout(() => {
            toast.classList.remove('is-visible');
            setTimeout(() => toast.remove(), 250);
        }, life);
    }

    // ---------- Saved settings ----------

    function loadSettings() {
        try {
            const raw = localStorage.getItem(SETTINGS_KEY);
            if (!raw) return null;
            const saved = JSON.parse(raw);
            return saved && typeof saved === 'object' ? saved : null;
        } catch (error) {
            return null;
        }
    }

    function saveSettings(data) {
        try {
            localStorage.setItem(SETTINGS_KEY, JSON.stringify(data));
        } catch (error) {
            // A full or blocked storage is not a problem. The app still works.
        }
    }

    // ---------- App ----------

    class App {
        constructor(processor) {
            this.processor = processor;

            this.dropzone = $('dropzone');
            this.fileInput = $('fileInput');
            this.previewGrid = $('previewGrid');
            this.filesSection = $('filesSection');
            this.fileCount = $('fileCount');
            this.summary = $('summary');

            this.presetSelect = $('presetSelect');
            this.widthInput = $('widthInput');
            this.heightInput = $('heightInput');
            this.keepRatio = $('keepRatio');
            this.useOriginal = $('useOriginal');
            this.formatSelect = $('formatSelect');
            this.qualityGroup = $('qualityGroup');
            this.qualityInput = $('qualityInput');
            this.qualityValue = $('qualityValue');
            this.targetSizeInput = $('targetSizeInput');
            this.filenameInput = $('filenameInput');
            this.resetSettings = $('resetSettings');

            this.batchButton = $('batchButton');
            this.resizeButton = $('resizeButton');
            this.downloadButton = $('downloadButton');
            this.clearButton = $('clearButton');

            this.progress = $('progress');
            this.progressBar = $('progressBar');
            this.progressText = $('progressText');

            this.installButton = $('installButton');
            this.aboutButton = $('aboutButton');
            this.aboutModal = $('aboutModal');
            this.closeModal = $('closeModal');
            this.closeModalFooter = $('closeModalFooter');

            this.cropModal = $('cropModal');
            this.cropStage = $('cropStage');
            this.cropCanvas = $('cropCanvas');
            this.cropBox = $('cropBox');
            this.cropName = $('cropName');
            this.cropSize = $('cropSize');
            this.cropApply = $('cropApply');
            this.cropReset = $('cropReset');
            this.cropSquare = $('cropSquare');
            this.closeCrop = $('closeCrop');

            this.cropEntry = null;
            this.cropInfo = null;
            this.cropRect = null;
            this.drag = null;
            this.installPrompt = null;
            this.lastFocus = null;
            this.busy = false;

            this.init();
        }

        init() {
            this.initUpload();
            this.initSettings();
            this.initActions();
            this.initModal();
            this.initCrop();
            this.initInstall();
            this.restoreSettings();
            this.disableUnsupportedFormats();
            this.updateFormatState();
            this.updateFileState();
        }

        // ----- Upload -----

        initUpload() {
            this.fileInput.addEventListener('change', (event) => {
                this.handleFiles(event.target.files);
                event.target.value = '';
            });

            let dragDepth = 0;

            const setDragging = (on) => this.dropzone.classList.toggle('is-dragging', on);

            window.addEventListener('dragenter', (event) => {
                event.preventDefault();
                dragDepth += 1;
                setDragging(true);
            });

            window.addEventListener('dragover', (event) => {
                event.preventDefault();
            });

            window.addEventListener('dragleave', (event) => {
                event.preventDefault();
                dragDepth = Math.max(0, dragDepth - 1);
                if (dragDepth === 0) setDragging(false);
            });

            window.addEventListener('drop', (event) => {
                event.preventDefault();
                dragDepth = 0;
                setDragging(false);
                if (event.dataTransfer && event.dataTransfer.files.length) {
                    this.handleFiles(event.dataTransfer.files);
                }
            });
        }

        handleFiles(fileList) {
            if (!fileList || !fileList.length) return;

            const { accepted, rejected, duplicates, heic, tooLarge, overLimit } = this.processor.addFiles(fileList);

            accepted.forEach((entry) => this.renderCard(entry));
            this.processor.resetResults();
            this.clearCardResults();
            this.updateFileState();

            if (heic.length) {
                const names = heic.length === 1 ? heic[0] : `${heic.length} HEIC photos`;
                showToast(`${names} cannot be opened. iPhone HEIC photos need the camera setting "Most Compatible", or open and share the photo from the Photos app.`, 'error');
            }
            if (rejected.length) {
                showToast(`${rejected.length} file(s) skipped because the format is not supported.`, 'info');
            }
            if (tooLarge) {
                showToast(`${tooLarge} file(s) skipped because each file must be under ${formatBytes(MAX_FILE_BYTES)}.`, 'info');
            }
            if (overLimit) {
                showToast(`${overLimit} file(s) skipped. The list holds up to ${MAX_FILES} images.`, 'info');
            }
            if (duplicates) {
                showToast(`${duplicates} file(s) were already in the list.`, 'info');
            }
            if (accepted.length) {
                showToast(`${accepted.length} image(s) added.`, 'success');
            }

            this.warnIfHeavy();
        }

        warnIfHeavy() {
            const bytes = this.processor.files.reduce((sum, entry) => sum + entry.file.size, 0);
            if (bytes < HEAVY_BATCH_BYTES) return;
            showToast(`This is a large set (${formatBytes(bytes)}). A phone can run out of memory. Process a few images at a time.`, 'error');
        }

        renderCard(entry) {
            const card = makeElement('article', 'card');
            card.dataset.id = entry.id;

            const thumb = makeElement('div', 'card-thumb');
            const image = new Image();
            image.alt = '';
            image.loading = 'lazy';
            image.src = entry.url;
            image.addEventListener('load', () => {
                entry.width = image.naturalWidth;
                entry.height = image.naturalHeight;
                this.updateCardMeta(card, entry);
            });
            thumb.appendChild(image);

            const info = makeElement('div', 'card-info');
            const name = makeElement('p', 'card-name', entry.file.name);
            name.title = entry.file.name;
            const meta = makeElement('p', 'card-meta', formatBytes(entry.file.size));
            info.append(name, meta);

            const row = makeElement('div', 'card-actions');
            const processButton = makeElement('button', 'card-button', 'Process');
            processButton.type = 'button';
            processButton.setAttribute('aria-label', `Process ${entry.file.name}`);
            processButton.addEventListener('click', () => this.processEntry(entry));

            const cropButton = makeElement('button', 'card-button', 'Crop');
            cropButton.type = 'button';
            cropButton.setAttribute('aria-label', `Crop ${entry.file.name}`);
            cropButton.addEventListener('click', () => this.openCrop(entry));

            const downloadButton = makeElement('button', 'card-button success', 'Save');
            downloadButton.type = 'button';
            downloadButton.hidden = true;
            downloadButton.setAttribute('aria-label', `Save the new copy of ${entry.file.name}`);
            downloadButton.addEventListener('click', () => {
                if (!entry.result) return;
                this.download(entry.result.blob, entry.result.filename);
                showToast(`Saved ${entry.result.filename}.`, 'success');
            });

            row.append(processButton, cropButton, downloadButton);

            const remove = makeElement('button', 'card-remove');
            remove.type = 'button';
            remove.innerHTML = '&times;';
            remove.setAttribute('aria-label', `Remove ${entry.file.name}`);
            remove.addEventListener('click', () => {
                this.processor.removeFile(entry.id);
                card.remove();
                this.clearCardResults();
                this.updateFileState();
            });

            card.append(thumb, info, row, remove);
            this.previewGrid.appendChild(card);
            this.updateCardMeta(card, entry);
        }

        updateCardMeta(card, entry) {
            const meta = card.querySelector('.card-meta');
            if (!meta) return;

            const parts = [formatBytes(entry.file.size)];
            if (entry.width && entry.height) parts.push(`${entry.width}\u00d7${entry.height}`);

            if (entry.result) {
                const saving = entry.file.size
                    ? Math.round((1 - entry.result.size / entry.file.size) * 100)
                    : 0;
                parts.push(`${formatBytes(entry.result.size)}, ${saving > 0 ? `-${saving}%` : 'no change'}`);
                card.classList.add('is-done');
            } else {
                parts.push(entry.crop ? 'cropped' : '');
                card.classList.remove('is-done');
            }

            meta.textContent = parts.filter(Boolean).join(' \u00b7 ');
        }

        updateCard(entry) {
            const card = this.previewGrid.querySelector(`.card[data-id="${entry.id}"]`);
            if (!card) return;
            this.updateCardMeta(card, entry);

            const saveButton = card.querySelector('.card-button.success');
            if (saveButton) saveButton.hidden = !entry.result;
        }

        clearCardResults() {
            this.processor.files.forEach((entry) => {
                entry.result = null;
                this.updateCard(entry);
            });
            this.downloadButton.hidden = true;
            this.downloadButton.textContent = 'Download ZIP';
        }

        updateFileState() {
            const count = this.processor.files.length;
            const bytes = this.processor.files.reduce((sum, entry) => sum + entry.file.size, 0);
            const busy = this.busy;

            this.filesSection.hidden = count === 0;
            this.fileCount.textContent = String(count);
            this.summary.textContent = count
                ? `${count} image${count === 1 ? '' : 's'} \u00b7 ${formatBytes(bytes)} in total`
                : '';

            this.batchButton.disabled = count === 0 || busy;
            this.resizeButton.disabled = count === 0 || busy;
            this.clearButton.hidden = count === 0;
            this.clearButton.disabled = busy;

            this.batchButton.textContent = count > 1 ? `Process all ${count}` : 'Process all';
        }

        // ----- Settings -----

        initSettings() {
            this.qualityInput.addEventListener('input', () => {
                this.qualityValue.textContent = `${this.qualityInput.value}%`;
                this.invalidateResults();
            });

            this.formatSelect.addEventListener('change', () => {
                this.updateFormatState();
                this.invalidateResults();
                this.saveCurrentSettings();
            });

            [this.widthInput, this.heightInput, this.targetSizeInput].forEach((input) => {
                input.addEventListener('input', () => {
                    if (input !== this.targetSizeInput) this.presetSelect.value = '';
                    this.invalidateResults();
                });
            });

            this.widthInput.addEventListener('input', () => this.syncRatio('width'));
            this.heightInput.addEventListener('input', () => this.syncRatio('height'));

            this.keepRatio.addEventListener('change', () => this.syncRatio('width'));

            this.presetSelect.addEventListener('change', () => {
                const preset = PRESETS[this.presetSelect.value];
                if (preset) {
                    this.widthInput.value = String(preset.width);
                    this.heightInput.value = preset.height ? String(preset.height) : '';
                    // A preset with two sides must give that exact size.
                    if (preset.height) this.keepRatio.checked = false;
                }
                this.invalidateResults();
                this.saveCurrentSettings();
            });

            this.useOriginal.addEventListener('click', () => {
                this.widthInput.value = '';
                this.heightInput.value = '';
                this.presetSelect.value = '';
                this.invalidateResults();
                this.saveCurrentSettings();
            });

            this.resetSettings.addEventListener('click', () => {
                this.applySettings({});
                this.updateFormatState();
                this.invalidateResults();
                this.saveCurrentSettings();
                showToast('Settings reset.', 'info');
            });

            this.filenameInput.addEventListener('input', () => {
                this.saveCurrentSettings();
                // A new name only changes the file names, not the image data.
                if (this.processor.zipBlob) this.renameBatchResults();
            });

            this.qualityInput.addEventListener('change', () => this.saveCurrentSettings());
            [this.widthInput, this.heightInput, this.targetSizeInput].forEach((input) => {
                input.addEventListener('change', () => this.saveCurrentSettings());
            });
        }

        renameBatchResults() {
            const prefix = cleanPrefix(this.filenameInput.value) || 'resized';
            this.processor.files.forEach((entry, index) => {
                if (!entry.result) return;
                const extension = entry.result.filename.split('.').pop();
                entry.result.filename = `${prefix}-${index + 1}.${extension}`;
            });
        }

        applySettings(saved) {
            this.widthInput.value = saved.width ? String(saved.width) : '';
            this.heightInput.value = saved.height ? String(saved.height) : '';
            this.keepRatio.checked = saved.keepRatio !== false;
            this.formatSelect.value = saved.format || 'original';
            this.qualityInput.value = saved.quality || 90;
            this.qualityValue.textContent = `${this.qualityInput.value}%`;
            this.filenameInput.value = saved.filenamePrefix || '';
            this.targetSizeInput.value = saved.targetSize || '';
            this.presetSelect.value = saved.preset && PRESETS[saved.preset] ? saved.preset : '';
        }

        restoreSettings() {
            const saved = loadSettings();
            if (!saved) return;
            this.applySettings(saved);
        }

        saveCurrentSettings() {
            saveSettings({
                width: this.widthInput.value,
                height: this.heightInput.value,
                keepRatio: this.keepRatio.checked,
                format: this.formatSelect.value,
                quality: this.qualityInput.value,
                filenamePrefix: this.filenameInput.value,
                targetSize: this.targetSizeInput.value,
                preset: this.presetSelect.value
            });
        }

        syncRatio(source) {
            if (!this.keepRatio.checked) return;

            const first = this.processor.files.find((entry) => entry.width && entry.height);
            if (!first) return;

            const ratio = first.width / first.height;
            const editingWidth = source === 'width';
            const sourceInput = editingWidth ? this.widthInput : this.heightInput;
            const targetInput = editingWidth ? this.heightInput : this.widthInput;

            const value = parseInt(sourceInput.value, 10);
            if (!Number.isFinite(value) || value <= 0) {
                targetInput.value = '';
                return;
            }
            targetInput.value = String(editingWidth ? Math.round(value / ratio) : Math.round(value * ratio));
        }

        updateFormatState() {
            const format = this.formatSelect.value;
            const usesQuality = format === 'image/jpeg' || format === 'image/webp';
            this.qualityInput.disabled = !usesQuality;
            this.qualityGroup.classList.toggle('is-inactive', !usesQuality);
        }

        disableUnsupportedFormats() {
            if (supportsWebP()) return;
            const option = this.formatSelect.querySelector('option[value="image/webp"]');
            if (option) option.remove();
        }

        getOptions() {
            const targetKB = parseInt(this.targetSizeInput.value, 10);
            return {
                targetWidth: clampSide(parseInt(this.widthInput.value, 10)),
                targetHeight: clampSide(parseInt(this.heightInput.value, 10)),
                keepRatio: this.keepRatio.checked,
                quality: parseInt(this.qualityInput.value, 10) / 100,
                outputFormat: this.formatSelect.value,
                filenamePrefix: cleanPrefix(this.filenameInput.value),
                targetBytes: Number.isFinite(targetKB) && targetKB > 0 ? targetKB * 1024 : null
            };
        }

        invalidateResults() {
            if (this.busy) return;
            this.processor.resetResults();
            this.clearCardResults();
        }

        // ----- Actions -----

        initActions() {
            this.resizeButton.addEventListener('click', () => this.processEntry(this.processor.files[0]));
            this.batchButton.addEventListener('click', () => this.processAll());
            this.downloadButton.addEventListener('click', () => this.downloadZip());
            this.clearButton.addEventListener('click', () => this.clearAll());
        }

        clearAll() {
            if (this.busy) return;
            const entries = this.processor.files.slice();
            if (!entries.length) return;

            this.processor.clear();
            this.previewGrid.replaceChildren();
            this.downloadButton.hidden = true;
            this.updateFileState();

            showToast(`${entries.length} image(s) removed from the list.`, 'info', {
                label: 'Undo',
                run: () => {
                    this.processor.files = entries;
                    entries.forEach((entry) => this.renderCard(entry));
                    this.updateFileState();
                }
            });
        }

        setBusy(isBusy) {
            this.busy = isBusy;
            this.widthInput.disabled = isBusy;
            this.heightInput.disabled = isBusy;
            this.presetSelect.disabled = isBusy;
            this.targetSizeInput.disabled = isBusy;
            this.formatSelect.disabled = isBusy;
            this.qualityInput.disabled = isBusy || this.formatSelect.value === 'image/png' || this.formatSelect.value === 'original';
            this.keepRatio.disabled = isBusy;
            this.filenameInput.disabled = isBusy;
            this.downloadButton.disabled = isBusy;
            this.updateFileState();
            if (!isBusy) this.updateFormatState();
        }

        showProgress(percent, text) {
            this.progress.hidden = false;
            this.progressBar.style.width = `${Math.max(0, Math.min(100, percent))}%`;
            this.progressText.textContent = text;
        }

        hideProgress() {
            this.progress.hidden = true;
            this.progressBar.style.width = '0%';
            this.progressText.textContent = '';
        }

        download(blob, filename) {
            const url = URL.createObjectURL(blob);
            const link = document.createElement('a');
            link.href = url;
            link.download = filename;
            document.body.appendChild(link);
            link.click();
            link.remove();
            setTimeout(() => URL.revokeObjectURL(url), 1000);
        }

        async processEntry(entry) {
            if (!entry || this.busy) return;

            this.setBusy(true);
            this.showProgress(10, `Processing ${entry.file.name}...`);

            try {
                const options = this.getOptions();
                const result = await this.processor.processFile(entry.file, options, entry.crop);
                const base = options.filenamePrefix || splitName(entry.file.name).base || 'image';

                entry.result = {
                    blob: result.blob,
                    filename: `${base}.${result.extension}`,
                    size: result.blob.size,
                    width: result.width,
                    height: result.height
                };
                this.updateCard(entry);
                this.download(result.blob, entry.result.filename);
                showToast(`Saved ${entry.result.filename}.`, 'success');
            } catch (error) {
                console.error(error);
                showToast(`Could not process the image: ${error.message}`, 'error');
            } finally {
                this.setBusy(false);
                this.hideProgress();
            }
        }

        async processAll() {
            if (!this.processor.files.length || this.busy) return;

            const options = this.getOptions();
            const total = this.processor.files.length;

            this.setBusy(true);
            this.showProgress(0, `Processing 0 of ${total}...`);

            try {
                const blob = await this.processor.processAll(options, (step) => {
                    if (step.phase === 'zip') {
                        this.showProgress(step.percent, 'Packing the ZIP file...');
                        return true;
                    }
                    const percent = (step.index - 1) / total * 90;
                    this.showProgress(percent, `Processing ${step.index} of ${step.total}: ${step.name}`);
                    this.updateCard(this.processor.files[step.index - 1]);
                    return true;
                });

                this.processor.files.forEach((entry) => this.updateCard(entry));
                this.showProgress(100, 'Done.');

                if (blob) {
                    this.downloadButton.hidden = false;
                    this.downloadButton.textContent = `Download ZIP (${formatBytes(blob.size)})`;
                    showToast(`${total} image(s) ready. Download the ZIP file or save one image from its card.`, 'success');
                }
            } catch (error) {
                console.error(error);
                showToast(`Batch failed: ${error.message}`, 'error');
            } finally {
                this.setBusy(false);
                setTimeout(() => this.hideProgress(), 900);
            }
        }

        downloadZip() {
            if (!this.processor.zipBlob) {
                showToast('Process the images first, then download the ZIP.', 'error');
                return;
            }
            const name = cleanPrefix(this.filenameInput.value) || 'resized-images';
            this.download(this.processor.zipBlob, `${name}.zip`);
            showToast('The ZIP file is downloading.', 'info');
        }

        // ----- Crop -----

        initCrop() {
            this.closeCrop.addEventListener('click', () => this.closeCropModal());
            this.cropApply.addEventListener('click', () => this.applyCrop());
            this.cropReset.addEventListener('click', () => this.setCropBox(0, 0, 1, 1));
            this.cropSquare.addEventListener('click', () => this.makeCropSquare());

            const stage = this.cropStage;
            const move = (event) => {
                this.dragTo(event);
                event.preventDefault();
            };
            const end = () => {
                if (!this.drag) return;
                this.drag = null;
                this.cropBox.classList.remove('is-dragging');
            };

            this.cropBox.addEventListener('pointerdown', (event) => {
                const handle = event.target.dataset ? event.target.dataset.handle : null;
                this.startDrag(event, handle ? 'resize' : 'move', handle || null);
                this.cropBox.setPointerCapture(event.pointerId);
                event.preventDefault();
            });

            this.cropBox.addEventListener('pointermove', (event) => {
                if (this.drag) move(event);
            });
            this.cropBox.addEventListener('pointerup', end);
            this.cropBox.addEventListener('pointercancel', end);

            this.cropBox.addEventListener('keydown', (event) => {
                const step = event.shiftKey ? 10 : 2;
                const keys = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] };
                const delta = keys[event.key];
                if (!delta) return;
                const rect = this.cropRect;
                const stageWidth = stage.clientWidth;
                const stageHeight = stage.clientHeight;
                const x = Math.min(Math.max(0, rect.x + delta[0]), stageWidth - rect.width);
                const y = Math.min(Math.max(0, rect.y + delta[1]), stageHeight - rect.height);
                this.setCropPixels(x, y, rect.width, rect.height);
                event.preventDefault();
            });

            this.cropModal.addEventListener('click', (event) => {
                if (event.target === this.cropModal) this.closeCropModal();
            });

            this.cropModal.addEventListener('keydown', (event) => {
                if (event.key === 'Escape') this.closeCropModal();
            });

            window.addEventListener('resize', () => {
                if (this.cropModal.hidden || !this.cropInfo) return;
                this.layoutCropStage();
            });
        }

        async openCrop(entry) {
            if (!entry || this.busy) return;

            this.lastFocus = document.activeElement;
            this.cropEntry = entry;
            this.cropName.textContent = entry.file.name;
            this.cropModal.hidden = false;
            requestAnimationFrame(() => this.cropModal.classList.add('is-open'));

            try {
                const upright = await renderUpright(entry.file, CROP_STAGE_SIDE);
                this.cropInfo = upright;
                const ctx = this.cropCanvas.getContext('2d');
                this.cropCanvas.width = upright.canvas.width;
                this.cropCanvas.height = upright.canvas.height;
                ctx.drawImage(upright.canvas, 0, 0);

                const scale = upright.canvas.width / upright.sourceWidth;
                const saved = entry.crop
                    ? {
                        x: entry.crop.x * scale,
                        y: entry.crop.y * scale,
                        width: entry.crop.width * scale,
                        height: entry.crop.height * scale
                    }
                    : { x: 0, y: 0, width: upright.canvas.width, height: upright.canvas.height };
                this.cropPending = saved;
                this.layoutCropStage();
                this.cropBox.focus();
            } catch (error) {
                console.error(error);
                showToast(`Could not open the crop window: ${error.message}`, 'error');
                this.closeCropModal();
            }
        }

        // Size the stage to the drawing and place the crop box.
        layoutCropStage() {
            const upright = this.cropInfo;
            if (!upright) return;

            const stageWidth = this.cropCanvas.clientWidth;
            const stageHeight = this.cropCanvas.clientHeight;
            if (!stageWidth || !stageHeight) return;

            const scale = stageWidth / upright.sourceWidth;
            const pending = this.cropPending || { x: 0, y: 0, width: upright.sourceWidth, height: upright.sourceHeight };
            this.setCropPixels(
                pending.x * scale,
                pending.y * scale,
                pending.width * scale,
                pending.height * scale
            );
        }

        setCropPixels(x, y, width, height) {
            const stageWidth = this.cropStage.clientWidth;
            const stageHeight = this.cropStage.clientHeight;
            const minSize = 16;

            width = Math.min(Math.max(minSize, width), stageWidth);
            height = Math.min(Math.max(minSize, height), stageHeight);
            x = Math.min(Math.max(0, x), stageWidth - width);
            y = Math.min(Math.max(0, y), stageHeight - height);

            this.cropRect = { x, y, width, height };
            this.cropBox.style.left = `${x}px`;
            this.cropBox.style.top = `${y}px`;
            this.cropBox.style.width = `${width}px`;
            this.cropBox.style.height = `${height}px`;
            this.updateCropInfoText();
        }

        setCropBox(fx, fy, fw, fh) {
            const stageWidth = this.cropStage.clientWidth;
            const stageHeight = this.cropStage.clientHeight;
            this.setCropPixels(fx * stageWidth, fy * stageHeight, fw * stageWidth, fh * stageHeight);
        }

        updateCropInfoText() {
            if (!this.cropRect || !this.cropInfo) return;
            const scale = this.cropInfo.sourceWidth / this.cropStage.clientWidth;
            const width = Math.round(this.cropRect.width * scale);
            const height = Math.round(this.cropRect.height * scale);
            this.cropSize.textContent = `Crop size: ${width} \u00d7 ${height}. Drag the box to move it. Drag a corner to change the size.`;
        }

        startDrag(event, mode, handle) {
            const rect = this.cropRect;
            if (!rect) return;
            this.drag = {
                mode,
                handle,
                startX: event.clientX,
                startY: event.clientY,
                rect: { ...rect }
            };
            this.cropBox.classList.add('is-dragging');
        }

        dragTo(event) {
            const drag = this.drag;
            if (!drag) return;

            const dx = event.clientX - drag.startX;
            const dy = event.clientY - drag.startY;
            const stageWidth = this.cropStage.clientWidth;
            const stageHeight = this.cropStage.clientHeight;
            const minSize = 16;
            let { x, y, width, height } = drag.rect;

            if (drag.mode === 'move') {
                this.setCropPixels(x + dx, y + dy, width, height);
                return;
            }

            const handle = drag.handle || 'se';
            if (handle.includes('e')) width = Math.max(minSize, drag.rect.width + dx);
            if (handle.includes('s')) height = Math.max(minSize, drag.rect.height + dy);
            if (handle.includes('w')) {
                width = Math.max(minSize, drag.rect.width - dx);
                x = drag.rect.x + (drag.rect.width - width);
            }
            if (handle.includes('n')) {
                height = Math.max(minSize, drag.rect.height - dy);
                y = drag.rect.y + (drag.rect.height - height);
            }
            width = Math.min(width, stageWidth - Math.max(0, x));
            height = Math.min(height, stageHeight - Math.max(0, y));
            this.setCropPixels(x, y, width, height);
        }

        makeCropSquare() {
            const rect = this.cropRect;
            if (!rect) return;
            const size = Math.min(rect.width, rect.height);
            const centreX = rect.x + rect.width / 2;
            const centreY = rect.y + rect.height / 2;
            this.setCropPixels(centreX - size / 2, centreY - size / 2, size, size);
        }

        applyCrop() {
            const entry = this.cropEntry;
            const rect = this.cropRect;
            const upright = this.cropInfo;
            if (!entry || !rect || !upright) {
                this.closeCropModal();
                return;
            }

            const scale = upright.sourceWidth / this.cropStage.clientWidth;
            const isFull = rect.x <= 1 && rect.y <= 1 &&
                rect.width >= this.cropStage.clientWidth - 1 &&
                rect.height >= this.cropStage.clientHeight - 1;

            entry.crop = isFull
                ? null
                : {
                    x: Math.round(rect.x * scale),
                    y: Math.round(rect.y * scale),
                    width: Math.round(rect.width * scale),
                    height: Math.round(rect.height * scale)
                };

            this.invalidateResults();
            this.updateCard(entry);
            this.closeCropModal();
            showToast(entry.crop ? 'Crop applied. Process the image to save it.' : 'Crop removed.', 'success');
        }

        closeCropModal() {
            this.cropModal.classList.remove('is-open');
            setTimeout(() => { this.cropModal.hidden = true; }, 200);
            this.cropEntry = null;
            this.cropInfo = null;
            this.cropRect = null;
            this.cropPending = null;
            this.drag = null;
            if (this.lastFocus && this.lastFocus.focus) this.lastFocus.focus();
        }

        // ----- Install -----

        initInstall() {
            window.addEventListener('beforeinstallprompt', (event) => {
                event.preventDefault();
                this.installPrompt = event;
                this.installButton.hidden = false;
            });

            this.installButton.addEventListener('click', async () => {
                if (!this.installPrompt) return;
                this.installButton.hidden = true;
                this.installPrompt.prompt();
                try {
                    await this.installPrompt.userChoice;
                } catch (error) {
                    // The user closed the prompt. Nothing to do.
                }
                this.installPrompt = null;
            });

            window.addEventListener('appinstalled', () => {
                this.installButton.hidden = true;
                this.installPrompt = null;
                showToast('The app is installed.', 'success');
            });
        }

        // ----- About modal -----

        initModal() {
            this.aboutButton.addEventListener('click', () => this.openModal());
            this.closeModal.addEventListener('click', () => this.closeAboutModal());
            this.closeModalFooter.addEventListener('click', () => this.closeAboutModal());

            this.aboutModal.addEventListener('click', (event) => {
                if (event.target === this.aboutModal) this.closeAboutModal();
            });

            document.addEventListener('keydown', (event) => {
                if (event.key === 'Escape' && !this.aboutModal.hidden) {
                    this.closeAboutModal();
                }
            });

            this.aboutModal.addEventListener('keydown', (event) => this.trapFocus(event));
        }

        openModal() {
            this.lastFocus = document.activeElement;
            this.aboutModal.hidden = false;
            requestAnimationFrame(() => this.aboutModal.classList.add('is-open'));
            this.closeModal.focus();
        }

        closeAboutModal() {
            this.aboutModal.classList.remove('is-open');
            setTimeout(() => { this.aboutModal.hidden = true; }, 200);
            if (this.lastFocus && this.lastFocus.focus) this.lastFocus.focus();
        }

        trapFocus(event) {
            if (event.key !== 'Tab') return;

            const focusable = this.aboutModal.querySelectorAll('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])');
            if (!focusable.length) return;

            const first = focusable[0];
            const last = focusable[focusable.length - 1];

            if (event.shiftKey && document.activeElement === first) {
                event.preventDefault();
                last.focus();
            } else if (!event.shiftKey && document.activeElement === last) {
                event.preventDefault();
                first.focus();
            }
        }
    }

    // Save the app on the device so it opens again without a network.
    function registerServiceWorker() {
        if (!('serviceWorker' in navigator)) return;
        navigator.serviceWorker.register('./sw.js').catch((error) => {
            console.warn('Offline use is not available.', error);
        });
    }

    document.addEventListener('DOMContentLoaded', () => {
        registerServiceWorker();

        if (!('JSZip' in window)) {
            showToast('The ZIP library did not load. Reload the page, then try again.', 'error');
            return;
        }
        new App(new ImageProcessor());
    });
})();
