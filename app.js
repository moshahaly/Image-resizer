(() => {
    'use strict';

    const VALID_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/bmp'];
    const MAX_SIDE = 20000;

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

    class ImageProcessor {
        constructor() {
            this.files = [];
            this.zipBlob = null;
            this.processing = false;
        }

        addFiles(fileList) {
            const accepted = [];
            let rejected = 0;
            let duplicates = 0;

            for (const file of Array.from(fileList)) {
                if (!VALID_TYPES.includes(file.type)) {
                    rejected += 1;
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
                    result: null
                });
            }

            this.files.push(...accepted);
            if (accepted.length) this.zipBlob = null;
            return { accepted, rejected, duplicates };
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

        async processFile(file, options) {
            const { targetWidth, targetHeight, quality, outputFormat, keepRatio } = options;

            const [info, decoded] = await Promise.all([
                readJpegInfo(file),
                decodeImage(file)
            ]);

            try {
                // Some browsers turn the photo while they decode it, even when asked not to.
                // A swapped size means the pixels are already in the right direction.
                const turnedByBrowser = info.orientation >= 5 &&
                    info.width > 0 && info.height > 0 &&
                    decoded.width === info.height && decoded.height === info.width;
                const orientation = turnedByBrowser ? 1 : info.orientation;

                const swapsSides = orientation >= 5;
                const orientedWidth = swapsSides ? decoded.height : decoded.width;
                const orientedHeight = swapsSides ? decoded.width : decoded.height;

                const { width, height } = calculateDimensions(
                    orientedWidth,
                    orientedHeight,
                    targetWidth,
                    targetHeight,
                    keepRatio
                );

                const canvas = document.createElement('canvas');
                canvas.width = width;
                canvas.height = height;
                const ctx = canvas.getContext('2d');
                if (!ctx) throw new Error('This browser cannot draw images.');

                ctx.imageSmoothingEnabled = true;
                ctx.imageSmoothingQuality = 'high';

                const matrix = ORIENTATION_MATRIX[orientation] || ORIENTATION_MATRIX[1];
                setOrientationTransform(ctx, matrix, decoded.width, decoded.height, width, height);
                ctx.drawImage(decoded.source, 0, 0);

                const output = resolveOutput(file, outputFormat);
                const qualityValue = ['image/jpeg', 'image/webp'].includes(output.mimeType)
                    ? quality
                    : undefined;
                const blob = await canvasToBlob(canvas, output.mimeType, qualityValue);

                let extension = output.extension;
                if (blob.type && blob.type !== output.mimeType) {
                    extension = blob.type === 'image/jpeg' ? 'jpg' : blob.type.split('/')[1];
                }

                return { blob, extension, width, height };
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

                    const result = await this.processFile(entry.file, options);
                    const filename = `${prefix}-${index + 1}.${result.extension}`;

                    entry.result = {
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

    // ---------- Toast messages ----------

    const toastArea = $('toasts');

    function showToast(message, type = 'info') {
        const toast = makeElement('div', `toast ${type}`, message);
        toast.setAttribute('role', type === 'error' ? 'alert' : 'status');
        toastArea.appendChild(toast);

        requestAnimationFrame(() => toast.classList.add('is-visible'));

        setTimeout(() => {
            toast.classList.remove('is-visible');
            setTimeout(() => toast.remove(), 250);
        }, type === 'error' ? 6000 : 4000);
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

            this.widthInput = $('widthInput');
            this.heightInput = $('heightInput');
            this.keepRatio = $('keepRatio');
            this.useOriginal = $('useOriginal');
            this.formatSelect = $('formatSelect');
            this.qualityGroup = $('qualityGroup');
            this.qualityInput = $('qualityInput');
            this.qualityValue = $('qualityValue');
            this.filenameInput = $('filenameInput');
            this.resetSettings = $('resetSettings');

            this.batchButton = $('batchButton');
            this.resizeButton = $('resizeButton');
            this.downloadButton = $('downloadButton');
            this.clearButton = $('clearButton');

            this.progress = $('progress');
            this.progressBar = $('progressBar');
            this.progressText = $('progressText');

            this.aboutButton = $('aboutButton');
            this.aboutModal = $('aboutModal');
            this.closeModal = $('closeModal');
            this.closeModalFooter = $('closeModalFooter');

            this.lastFocus = null;
            this.busy = false;

            this.init();
        }

        init() {
            this.initUpload();
            this.initSettings();
            this.initActions();
            this.initModal();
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

            const { accepted, rejected, duplicates } = this.processor.addFiles(fileList);

            accepted.forEach((entry) => this.renderCard(entry));
            this.processor.resetResults();
            this.clearCardResults();
            this.updateFileState();

            if (rejected && !accepted.length) {
                showToast('Those files are not images this app can open.', 'error');
            } else if (rejected) {
                showToast(`${rejected} file(s) skipped because the format is not supported.`, 'info');
            }
            if (duplicates) {
                showToast(`${duplicates} file(s) were already in the list.`, 'info');
            }
            if (accepted.length) {
                showToast(`${accepted.length} image(s) added.`, 'success');
            }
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

            card.append(thumb, info, remove);
            this.previewGrid.appendChild(card);
            this.updateCardMeta(card, entry);
        }

        updateCardMeta(card, entry) {
            const meta = card.querySelector('.card-meta');
            if (!meta) return;

            const parts = [formatBytes(entry.file.size)];
            if (entry.width && entry.height) parts.push(`${entry.width}\u00d7${entry.height}`);

            if (entry.result) {
                parts.push(`now ${formatBytes(entry.result.size)}`);
                card.classList.add('is-done');
            } else {
                card.classList.remove('is-done');
            }
            meta.textContent = parts.join(' \u00b7 ');
        }

        updateCard(entry) {
            const card = this.previewGrid.querySelector(`.card[data-id="${entry.id}"]`);
            if (card) this.updateCardMeta(card, entry);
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
            });

            [this.widthInput, this.heightInput].forEach((input) => {
                input.addEventListener('input', () => this.invalidateResults());
            });

            this.widthInput.addEventListener('input', () => this.syncRatio('width'));
            this.heightInput.addEventListener('input', () => this.syncRatio('height'));

            this.keepRatio.addEventListener('change', () => this.syncRatio('width'));

            this.useOriginal.addEventListener('click', () => {
                this.widthInput.value = '';
                this.heightInput.value = '';
                this.invalidateResults();
            });

            this.resetSettings.addEventListener('click', () => {
                this.widthInput.value = '';
                this.heightInput.value = '';
                this.keepRatio.checked = true;
                this.formatSelect.value = 'original';
                this.qualityInput.value = 90;
                this.qualityValue.textContent = '90%';
                this.filenameInput.value = '';
                this.updateFormatState();
                this.invalidateResults();
                showToast('Settings reset.', 'info');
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
            return {
                targetWidth: clampSide(parseInt(this.widthInput.value, 10)),
                targetHeight: clampSide(parseInt(this.heightInput.value, 10)),
                keepRatio: this.keepRatio.checked,
                quality: parseInt(this.qualityInput.value, 10) / 100,
                outputFormat: this.formatSelect.value,
                filenamePrefix: cleanPrefix(this.filenameInput.value)
            };
        }

        invalidateResults() {
            if (this.busy) return;
            this.processor.resetResults();
            this.clearCardResults();
        }

        // ----- Actions -----

        initActions() {
            this.resizeButton.addEventListener('click', () => this.processFirst());
            this.batchButton.addEventListener('click', () => this.processAll());
            this.downloadButton.addEventListener('click', () => this.downloadZip());
            this.clearButton.addEventListener('click', () => {
                this.processor.clear();
                this.previewGrid.replaceChildren();
                this.downloadButton.hidden = true;
                this.updateFileState();
                showToast('The image list is empty.', 'info');
            });
        }

        setBusy(isBusy) {
            this.busy = isBusy;
            this.widthInput.disabled = isBusy;
            this.heightInput.disabled = isBusy;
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

        async processFirst() {
            const entry = this.processor.files[0];
            if (!entry || this.busy) return;

            this.setBusy(true);
            this.showProgress(10, `Processing ${entry.file.name}...`);

            try {
                const options = this.getOptions();
                const result = await this.processor.processFile(entry.file, options);
                const base = options.filenamePrefix || splitName(entry.file.name).base || 'image';

                entry.result = {
                    size: result.blob.size,
                    width: result.width,
                    height: result.height
                };
                this.updateCard(entry);
                this.download(result.blob, `${base}.${result.extension}`);
                showToast(`Saved ${base}.${result.extension}.`, 'success');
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
                    showToast(`${total} image(s) ready. Download the ZIP file.`, 'success');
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
