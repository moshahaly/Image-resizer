const { test, expect } = require('@playwright/test');
const fs = require('fs');
const path = require('path');

const fixture = (name) => path.join(__dirname, 'fixtures', name);

async function addFiles(page, names) {
    await page.setInputFiles('#fileInput', names.map(fixture));
}

async function toBase64(filePath) {
    return fs.readFileSync(filePath).toString('base64');
}

// Read the size and two pixels of an image file inside the browser.
async function readImage(page, filePath) {
    const base64 = await toBase64(filePath);
    return page.evaluate(async (data) => {
        const binary = atob(data);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
        const bitmap = await createImageBitmap(new Blob([bytes]));
        const canvas = document.createElement('canvas');
        canvas.width = bitmap.width;
        canvas.height = bitmap.height;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(bitmap, 0, 0);
        const pixelAt = (x, y) => Array.from(ctx.getImageData(x, y, 1, 1).data).slice(0, 3);
        return {
            width: bitmap.width,
            height: bitmap.height,
            top: pixelAt(Math.floor(bitmap.width / 2), 2),
            left: pixelAt(2, Math.floor(bitmap.height / 2)),
            right: pixelAt(bitmap.width - 3, Math.floor(bitmap.height / 2))
        };
    }, base64);
}

async function readZip(page, filePath) {
    const base64 = await toBase64(filePath);
    return page.evaluate(async (data) => {
        const binary = atob(data);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
        const zip = await window.JSZip.loadAsync(bytes);
        return Object.keys(zip.files);
    }, base64);
}

async function cardButton(page, index, label) {
    return page.locator('.card').nth(index).locator('button.card-button', { hasText: label });
}

test('opens the app and keeps the local-only promise in the page', async ({ page }) => {
    await page.goto('/index.html');
    await expect(page).toHaveTitle('Ultimate Image Resizer Pro');
    await expect(page.locator('#settingsTitle')).toBeVisible();
    await expect(page.locator('footer')).toContainText('Everything runs on your device');
});

test('turns a rotated phone photo upright and keeps the red edge at the top', async ({ page }) => {
    await page.goto('/index.html');
    await addFiles(page, ['rotated.jpg']);
    await expect(page.locator('.card')).toHaveCount(1);

    await page.fill('#widthInput', '400');
    const [download] = await Promise.all([
        page.waitForEvent('download'),
        page.click('#resizeButton')
    ]);

    expect(download.suggestedFilename()).toBe('rotated.jpg');
    const info = await readImage(page, await download.path());

    expect(info.width).toBe(400);
    expect(info.height).toBe(600);
    expect(info.top[0]).toBeGreaterThan(160);
    expect(info.top[1]).toBeLessThan(90);
});

test('gives a ZIP for a batch and saves one image from its card', async ({ page }) => {
    await page.goto('/index.html');
    await addFiles(page, ['plain.jpg', 'rotated.jpg']);
    await expect(page.locator('.card')).toHaveCount(2);

    await page.click('#batchButton');
    const zipButton = page.locator('#downloadButton');
    await expect(zipButton).toBeVisible();

    const [zipDownload] = await Promise.all([
        page.waitForEvent('download'),
        zipButton.click()
    ]);

    expect(zipDownload.suggestedFilename()).toBe('resized-images.zip');
    const names = await readZip(page, await zipDownload.path());
    expect(names.sort()).toEqual(['resized-1.jpg', 'resized-2.jpg']);

    const saveButton = await cardButton(page, 1, 'Save');
    await expect(saveButton).toBeVisible();

    const [imageDownload] = await Promise.all([
        page.waitForEvent('download'),
        saveButton.click()
    ]);
    expect(imageDownload.suggestedFilename()).toBe('resized-2.jpg');
    const info = await readImage(page, await imageDownload.path());
    expect(info.width).toBe(800);
    expect(info.height).toBe(1200);
});

test('crops a photo to a square', async ({ page }) => {
    await page.goto('/index.html');
    await addFiles(page, ['plain.jpg']);
    await expect(page.locator('.card')).toHaveCount(1);

    await (await cardButton(page, 0, 'Crop')).click();
    await expect(page.locator('#cropModal')).toBeVisible();
    await page.click('#cropSquare');
    await expect(page.locator('#cropSize')).toContainText('Crop size: 600 \u00d7 600');
    await page.click('#cropApply');
    await expect(page.locator('#cropModal')).toBeHidden();
    await expect(page.locator('.card-meta').first()).toContainText('cropped');

    await page.fill('#widthInput', '200');
    await page.fill('#heightInput', '200');

    const [download] = await Promise.all([
        page.waitForEvent('download'),
        (await cardButton(page, 0, 'Process')).click()
    ]);

    const info = await readImage(page, await download.path());
    expect(info.width).toBe(200);
    expect(info.height).toBe(200);
});

test('moves and resizes the crop box with the mouse', async ({ page }) => {
    await page.goto('/index.html');
    await addFiles(page, ['plain.jpg']);
    await expect(page.locator('.card')).toHaveCount(1);

    await (await cardButton(page, 0, 'Crop')).click();
    await expect(page.locator('#cropModal')).toBeVisible();

    const handle = page.locator('.crop-handle.se');
    const box = await handle.boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x - 80, box.y - 80, { steps: 5 });
    await page.mouse.up();
    await expect(page.locator('#cropSize')).not.toContainText('800 \u00d7 600');

    const cropBox = page.locator('#cropBox');
    const start = await cropBox.boundingBox();
    await page.mouse.move(start.x + start.width / 2, start.y + start.height / 2);
    await page.mouse.down();
    await page.mouse.move(start.x + start.width / 2 + 30, start.y + start.height / 2 + 20, { steps: 5 });
    await page.mouse.up();
    const moved = await cropBox.boundingBox();
    expect(Math.round(moved.x - start.x)).toBeGreaterThan(10);

    await page.click('#cropApply');
    await expect(page.locator('.card-meta').first()).toContainText('cropped');
});

test('uses a preset size', async ({ page }) => {
    await page.goto('/index.html');
    await addFiles(page, ['plain.jpg']);
    await page.selectOption('#presetSelect', 'profile');
    await expect(page.locator('#widthInput')).toHaveValue('500');
    await expect(page.locator('#heightInput')).toHaveValue('500');

    const [download] = await Promise.all([
        page.waitForEvent('download'),
        page.click('#resizeButton')
    ]);
    const info = await readImage(page, await download.path());
    expect(info.width).toBe(500);
    expect(info.height).toBe(500);
});

test('lowers the quality until the file fits the target size', async ({ page }) => {
    await page.goto('/index.html');
    await addFiles(page, ['noise.jpg']);
    await expect(page.locator('.card')).toHaveCount(1);

    await page.fill('#widthInput', '600');
    await page.selectOption('#formatSelect', 'image/jpeg');
    await page.locator('#qualityInput').fill('100');
    await page.fill('#targetSizeInput', '100');

    const [download] = await Promise.all([
        page.waitForEvent('download'),
        page.click('#resizeButton')
    ]);

    const file = await download.path();
    expect(fs.statSync(file).size).toBeLessThanOrEqual(100 * 1024);
});

test('keeps the settings after a reload', async ({ page }) => {
    await page.goto('/index.html');
    await page.fill('#widthInput', '333');
    await page.selectOption('#formatSelect', 'image/webp');
    await page.fill('#filenameInput', 'my-photo');

    await page.reload();
    await expect(page.locator('#widthInput')).toHaveValue('333');
    await expect(page.locator('#formatSelect')).toHaveValue('image/webp');
    await expect(page.locator('#filenameInput')).toHaveValue('my-photo');
});

test('brings the list back after Clear all', async ({ page }) => {
    await page.goto('/index.html');
    await addFiles(page, ['plain.jpg', 'rotated.jpg']);
    await expect(page.locator('.card')).toHaveCount(2);

    await page.click('#clearButton');
    await expect(page.locator('.card')).toHaveCount(0);

    await page.locator('.toast-action', { hasText: 'Undo' }).click();
    await expect(page.locator('.card')).toHaveCount(2);
});

test('explains an iPhone HEIC photo instead of failing quietly', async ({ page }) => {
    await page.goto('/index.html');
    await page.setInputFiles('#fileInput', {
        name: 'IMG_0001.heic',
        mimeType: 'image/heic',
        buffer: Buffer.from('not really a photo')
    });

    await expect(page.locator('.toast.error')).toContainText('Most Compatible');
    await expect(page.locator('.card')).toHaveCount(0);
});
