#!/usr/bin/env python3
"""
bt-atlas painter mode: turn AI-generated art on a flat chroma-key background into a clean RGBA decal.

Image generators cannot give real transparency, so emblems, badges and logos for painter decals are generated on a
flat key colour (pure green #00FF00; pure magenta #FF00FF when the art itself is green) and keyed here:
  1. pixels whose key channels beat the other channels by --strength are background;
  2. foreground specks are dropped and the edge pulled in by one pixel, so no key-coloured fringe survives;
  3. the key colour's spill is taken off the remaining pixels (only the shared amount, so reds, blues and yellows are
     untouched);
  4. the art is trimmed to its bounds plus --margin, centred in a square (or kept at its aspect with --keep-aspect),
     area-downsampled to --size with a soft one-pixel edge;
  5. transparent pixels take the colour of the nearest art pixel, so mip-maps never pull the key colour back in.

Prompt the generator for: "flat vector sticker, bold clean shapes, thick dark outline, no text, no gradients, no
shading, centred, filling about 75% of the image, on a perfectly uniform flat solid chroma-key green #00FF00
background edge to edge, no shadow, and no green anywhere inside the art".

Usage:
  python3 key_art.py <raw.png> <out.png> [--key "#00FF00"] [--size 1024] [--margin 0.04] [--strength 96]
      [--keep-aspect]
"""
import argparse
import sys


def ensure_dependencies():
    """Installs Pillow, numpy and scipy on first run, so only Python itself is needed."""
    import importlib
    import subprocess
    for module, package in (("PIL", "pillow"), ("numpy", "numpy"), ("scipy", "scipy")):
        try:
            importlib.import_module(module)
        except ImportError:
            print(f"[key_art] installing missing dependency: {package} ...")
            subprocess.check_call([sys.executable, "-m", "pip", "install", "--user", "--quiet", package])


ensure_dependencies()

import numpy as np                      # noqa: E402
from PIL import Image                   # noqa: E402
from scipy import ndimage               # noqa: E402

MIN_SPECK_AREA_SHARE = 0.0005           # foreground islands smaller than this share of the image are dropped
FRINGE_ERODE_PIXELS = 1                 # source pixels removed from the art's edge
EDGE_SOFTNESS_SIGMA = 0.5               # Gaussian sigma of the final alpha edge, output pixels
MIN_ALPHA = 1.0 / 255.0                 # alpha below this is written as fully transparent
KEY_CHANNEL_LEVEL = 127                 # a key colour channel above this level counts as a key channel


def main():
    """Parses the command line and keys one image."""
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("source")
    parser.add_argument("output")
    parser.add_argument("--key", default="#00FF00", help="the flat background colour")
    parser.add_argument("--size", type=int, default=1024, help="output side (the longer side with --keep-aspect)")
    parser.add_argument("--margin", type=float, default=0.04, help="empty border on each side, share of the side")
    parser.add_argument("--strength", type=float, default=96.0, help="key-channel lead (0-255) that is background")
    parser.add_argument("--keep-aspect", action="store_true", help="keep the art's aspect instead of a square")
    arguments = parser.parse_args()
    rgb = np.asarray(Image.open(arguments.source).convert("RGB"), np.float32)
    keyed = key_image(rgb, key_channel_flags(arguments.key), arguments)
    Image.fromarray(keyed).save(arguments.output)
    coverage = float((keyed[:, :, 3] > 127).mean())
    print(f"WROTE {arguments.output} {keyed.shape[1]}x{keyed.shape[0]}, art covers {coverage:.0%}")


def key_channel_flags(key_colour):
    """A flag per RGB channel: True where the key colour is lit (green -> G; magenta -> R and B)."""
    digits = key_colour.lstrip("#")
    levels = [int(digits[index:index + 2], 16) for index in (0, 2, 4)]
    flags = np.array([level > KEY_CHANNEL_LEVEL for level in levels])
    if flags.all() or not flags.any():
        raise SystemExit(f"key_art.py: {key_colour} is not a usable key colour (use a saturated green or magenta)")
    return flags


def key_image(rgb, key_channels, arguments):
    """Keys, despills, trims and resizes; returns uint8 RGBA."""
    lead = key_channel_lead(rgb, key_channels)
    foreground = clean_foreground(lead <= arguments.strength)
    if not foreground.any():
        raise SystemExit("key_art.py: nothing left after keying - check --key and --strength")
    despilled = rgb.copy()
    despilled[..., key_channels] -= np.maximum(lead, 0.0)[..., None]
    _, nearest = ndimage.distance_transform_edt(~foreground, return_indices=True)
    filled = despilled[nearest[0], nearest[1]]
    cropped_rgb, cropped_alpha = crop_around(filled, foreground.astype(np.float32), arguments.margin,
                                             arguments.keep_aspect)
    return resize(cropped_rgb, cropped_alpha, arguments.size)


def key_channel_lead(rgb, key_channels):
    """How far the weakest key channel leads the strongest other channel, per pixel (negative = no key colour)."""
    return rgb[..., key_channels].min(axis=-1) - rgb[..., ~key_channels].max(axis=-1)


def clean_foreground(foreground):
    """Drops small specks and erodes the edge so no key-coloured fringe remains."""
    labels, count = ndimage.label(foreground)
    if count:
        areas = ndimage.sum(foreground, labels, index=np.arange(1, count + 1))
        foreground = np.isin(labels, np.flatnonzero(areas >= MIN_SPECK_AREA_SHARE * foreground.size) + 1)
    return ndimage.binary_erosion(foreground, iterations=FRINGE_ERODE_PIXELS)


def crop_around(rgb, alpha, margin, keep_aspect):
    """Crops around the art's bounds with `margin` free on each side: a centred square unless keep_aspect."""
    rows, columns = np.flatnonzero(alpha.any(axis=1)), np.flatnonzero(alpha.any(axis=0))
    content_height, content_width = rows[-1] - rows[0] + 1, columns[-1] - columns[0] + 1
    if keep_aspect:
        box_height = int(np.ceil(content_height / (1.0 - 2.0 * margin)))
        box_width = int(np.ceil(content_width / (1.0 - 2.0 * margin)))
    else:
        box_height = box_width = int(np.ceil(max(content_height, content_width) / (1.0 - 2.0 * margin)))
    top = int(round((rows[0] + rows[-1] + 1) / 2.0 - box_height / 2.0))
    left = int(round((columns[0] + columns[-1] + 1) / 2.0 - box_width / 2.0))
    padding = max(box_height, box_width)
    padded_rgb = np.pad(rgb, ((padding, padding), (padding, padding), (0, 0)), mode="edge")
    padded_alpha = np.pad(alpha, padding, mode="constant")
    row_slice = slice(top + padding, top + padding + box_height)
    column_slice = slice(left + padding, left + padding + box_width)
    return padded_rgb[row_slice, column_slice], padded_alpha[row_slice, column_slice]


def resize(rgb, alpha, size):
    """Area-downsamples to `size` on the longer side, softens the alpha edge, returns uint8 RGBA."""
    scale = size / max(rgb.shape[:2])
    shape = (max(1, int(round(rgb.shape[1] * scale))), max(1, int(round(rgb.shape[0] * scale))))
    resized_rgb = np.asarray(Image.fromarray(np.clip(rgb, 0, 255).astype(np.uint8)).resize(shape, Image.BOX))
    resized_alpha = np.asarray(Image.fromarray(alpha.astype(np.float32)).resize(shape, Image.BOX), np.float32)
    soft = ndimage.gaussian_filter(resized_alpha, EDGE_SOFTNESS_SIGMA)
    soft[soft < MIN_ALPHA] = 0.0
    return np.dstack([resized_rgb, np.clip(np.round(soft * 255.0), 0, 255).astype(np.uint8)])


if __name__ == "__main__":
    main()
