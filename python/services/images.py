"""Turns an uploaded photo's bytes into upright BGR pixels, the one decoder for renditions and face search.

OpenCV reads JPEG, PNG and WebP fastest and applies their EXIF orientation itself. It cannot read HEIC or HEIF, the
format iPhones save, so those go through Pillow with pillow-heif.
"""

import io

import cv2
import numpy as np
from PIL import Image, ImageOps
from pillow_heif import register_heif_opener

register_heif_opener()


def decode(data: bytes) -> np.ndarray | None:
    """The photo as upright BGR pixels, or None when it can't be read."""
    try:
        pixels = cv2.imdecode(np.frombuffer(data, np.uint8), cv2.IMREAD_COLOR)
    except cv2.error:
        # Empty and malformed uploads may raise instead of returning None.
        pixels = None
    if pixels is not None:
        return pixels
    try:
        with Image.open(io.BytesIO(data)) as image:
            # libheif already turns HEIC upright from its rotation box and pillow-heif then clears the EXIF
            # orientation, so this turns only other Pillow formats and can't rotate a HEIC twice.
            upright = ImageOps.exif_transpose(image).convert("RGB")
    except Exception:
        return None
    return cv2.cvtColor(np.asarray(upright), cv2.COLOR_RGB2BGR)
