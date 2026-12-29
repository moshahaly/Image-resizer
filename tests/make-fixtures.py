"""Make the test images. Run: python3 tests/make-fixtures.py"""

from pathlib import Path

from PIL import Image, ImageDraw

HERE = Path(__file__).parent / "fixtures"
HERE.mkdir(parents=True, exist_ok=True)


def exif_orientation(value):
    exif = Image.Exif()
    exif[0x0112] = value
    return exif


# A phone photo: the pixels are stored on their side, EXIF says "turn 90".
# After turning, the red edge is at the top and the size is 800 x 1200.
rotated = Image.new("RGB", (1200, 800), (30, 100, 220))
draw = ImageDraw.Draw(rotated)
draw.rectangle([0, 0, 300, 800], fill=(220, 40, 41))
rotated.save(HERE / "rotated.jpg", quality=95, exif=exif_orientation(6))

# A plain landscape photo.
plain = Image.new("RGB", (800, 600), (250, 250, 250))
draw = ImageDraw.Draw(plain)
for y in range(600):
    draw.line([(0, y), (800, y)], fill=(40 + y // 8, 120, 200 - y // 8))
plain.save(HERE / "plain.jpg", quality=92)

# Noise does not compress, so it shows the target file size at work.
noise = Image.effect_noise((900, 700), 80).convert("RGB")
noise.save(HERE / "noise.jpg", quality=92)

print("Fixtures written to", HERE)
