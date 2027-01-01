"""Turns an uploaded photo's bytes into upright BGR pixels, the one decoder for renditions and face search.

OpenCV reads JPEG, PNG and WebP fastest and applies their EXIF orientation itself. It cannot read HEIC or HEIF, the
format iPhones save, so those go through Pillow with pillow-heif.
"""

import io

import cv2
import numpy as np
from PIL import Image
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
        # Only HEIF: other formats Pillow reads, such as GIF, were refused as unreadable before and must stay so.
        # libheif turns the photo upright from its rotation box and pillow-heif clears the EXIF orientation, so
        # there is nothing left to turn here.
        with Image.open(io.BytesIO(data), formats=["HEIF"]) as image:
            pixels = np.asarray(image.convert("RGB"))
    except Exception:
        return None
    return cv2.cvtColor(pixels, cv2.COLOR_RGB2BGR)
