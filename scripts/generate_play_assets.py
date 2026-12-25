#!/usr/bin/env python3
"""Generate crisp Google Play Store listing graphics (phone + tablet) for Seyru.

Outputs RGB PNGs with zero alpha channel into store/play/screenshots/.
Uses only synthetic sample names/data and supplied brand assets (icon.png, silk.png).
Note: Keep genuine device captures separate inside release/android/ per store/RELEASE.md.
"""
from __future__ import annotations

from pathlib import Path
from PIL import Image, ImageDraw, ImageFilter, ImageFont

ROOT = Path(__file__).resolve().parents[1]
OUT_PHONE = ROOT / "store" / "play" / "screenshots" / "phone"
OUT_TAB7 = ROOT / "store" / "play" / "screenshots" / "tablet-7in"
OUT_TAB10 = ROOT / "store" / "play" / "screenshots" / "tablet-10in"

FONT_BOLD = "/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf"
FONT_REG = "/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf"
FONT_MONO = "/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf"

INK = "#071719"
INK_DEEP = "#040D0E"
SURFACE = "#102629"
RAISED = "#18363A"
MINT = "#A6F2CE"
MINT_SUBTLE = "#102E2A"
MINT_BORDER = "#2F6655"
TEXT = "#F3FAF7"
MUTED = "#B6C9C4"
ON_MINT = "#071719"
DIVIDER = "#163135"
WHITE = "#FFFFFF"


def font(path: str, size: int) -> ImageFont.FreeTypeFont:
    return ImageFont.truetype(path, size)


def hex_rgb(h: str) -> tuple[int, int, int]:
    h = h.lstrip("#")
    return tuple(int(h[i : i + 2], 16) for i in (0, 2, 4))  # type: ignore[return-value]


def make_canvas(w: int, h: int, silk_opacity: float = 0.28) -> Image.Image:
    base = Image.new("RGB", (w, h), hex_rgb(INK))
    silk_path = ROOT / "design" / "silk.png"
    if silk_path.exists():
        silk = Image.open(silk_path).convert("RGB")
        # Crop/cover to bottom/upper band subtly for depth
        scale = max(w / silk.width, h / silk.height)
        sw, sh = int(silk.width * scale), int(silk.height * scale)
        silk = silk.resize((sw, sh), Image.LANCZOS)
        left = (sw - w) // 2
        top = (sh - h) // 2
        silk = silk.crop((left, top, left + w, top + h))
        base = Image.blend(base, silk, silk_opacity)
    return base


def draw_header(draw: ImageDraw.ImageDraw, w: int, s: float, tag: str, title: str, subtitle: str) -> int:
    pad = int(84 * s)
    y = int(112 * s)
    # Tag pill
    tf = font(FONT_BOLD, int(24 * s))
    tw = int(draw.textlength(tag, font=tf))
    pw = tw + int(42 * s)
    ph = int(48 * s)
    px = (w - pw) // 2
    draw.rounded_rectangle([px, y, px + pw, y + ph], radius=ph // 2, fill=hex_rgb(MINT_SUBTLE), outline=hex_rgb(MINT_BORDER), width=max(2, int(2 * s)))
    draw.text((w // 2, y + ph // 2), tag, font=tf, fill=hex_rgb(MINT), anchor="mm")
    y += ph + int(34 * s)

    # Title
    hf = font(FONT_BOLD, int(62 * s))
    for line in title.split("\n"):
        draw.text((w // 2, y + int(34 * s)), line, font=hf, fill=hex_rgb(TEXT), anchor="mm")
        y += int(72 * s)
    y += int(10 * s)

    # Subtitle
    sf = font(FONT_REG, int(30 * s))
    for line in subtitle.split("\n"):
        draw.text((w // 2, y + int(18 * s)), line, font=sf, fill=hex_rgb(MUTED), anchor="mm")
        y += int(40 * s)
    return max(y + int(44 * s), int(360 * s))


def draw_phone_frame(img: Image.Image, box: tuple[int, int, int, int], s: float) -> tuple[int, int, int, int]:
    x0, y0, x1, y1 = box
    # Soft glow behind phone
    glow = Image.new("RGBA", img.size, (0, 0, 0, 0))
    gd = ImageDraw.Draw(glow)
    r = int(58 * s)
    gd.rounded_rectangle([x0 - int(18 * s), y0 - int(18 * s), x1 + int(18 * s), y1 + int(18 * s)], radius=r + int(14 * s), fill=(166, 242, 206, 28))
    glow = glow.filter(ImageFilter.GaussianBlur(radius=int(24 * s)))
    img.paste(Image.alpha_composite(img.convert("RGBA"), glow).convert("RGB"))

    draw = ImageDraw.Draw(img)
    # Outer metallic rim
    draw.rounded_rectangle([x0, y0, x1, y1], radius=r, fill=hex_rgb(INK_DEEP), outline=hex_rgb("#2C514C"), width=max(3, int(4 * s)))
    inset = int(18 * s)
    ix0, iy0, ix1, iy1 = x0 + inset, y0 + inset, x1 - inset, y1 - inset
    draw.rounded_rectangle([ix0, iy0, ix1, iy1], radius=int(44 * s), fill=hex_rgb(INK))
    # Subtle notch / camera pill
    nw = int(130 * s)
    nh = int(28 * s)
    nx0 = (ix0 + ix1 - nw) // 2
    draw.rounded_rectangle([nx0, iy0 + int(16 * s), nx0 + nw, iy0 + int(16 * s) + nh], radius=nh // 2, fill=hex_rgb("#020809"))
    return (ix0, iy0 + int(56 * s), ix1, iy1 - int(22 * s))


def draw_app_topbar(draw: ImageDraw.ImageDraw, inner: tuple[int, int, int, int], s: float, left: str, right: str = "Lock now") -> int:
    x0, y0, x1, _ = inner
    pad = int(34 * s)
    lf = font(FONT_BOLD, int(30 * s))
    rf = font(FONT_BOLD, int(23 * s))
    draw.text((x0 + pad, y0 + int(24 * s)), left, font=lf, fill=hex_rgb(TEXT), anchor="lm")
    draw.text((x1 - pad, y0 + int(24 * s)), right, font=rf, fill=hex_rgb(MINT), anchor="rm")
    return y0 + int(68 * s)


def load_icon(size: int) -> Image.Image:
    icon = Image.open(ROOT / "store" / "play" / "icon.png").convert("RGB")
    return icon.resize((size, size), Image.LANCZOS)


def slide_chat(w: int, h: int) -> Image.Image:
    s = w / 1080.0
    img = make_canvas(w, h, 0.25)
    draw = ImageDraw.Draw(img)
    top = draw_header(draw, w, s, "END-TO-END ENCRYPTED", "Just between us.", "Private 1-to-1 chats. Read messages clear on exit.")
    margin = int(108 * s)
    inner = draw_phone_frame(img, (margin, top, w - margin, h - int(72 * s)), s)
    draw = ImageDraw.Draw(img)
    x0, _, x1, y1 = inner
    pad = int(34 * s)
    y = draw_app_topbar(draw, inner, s, "‹  Mira", "Call  Video")

    # Trust subtitle
    draw.text((x0 + pad, y + int(6 * s)), "Verified contact  ·  High privacy", font=font(FONT_REG, int(22 * s)), fill=hex_rgb(MUTED), anchor="lm")
    y += int(42 * s)
    draw.line([(x0 + pad, y), (x1 - pad, y)], fill=hex_rgb(DIVIDER), width=2)
    y += int(30 * s)

    # Read clear pill
    draw.text(((x0 + x1) // 2, y + int(10 * s)), "Read messages clear when you leave.", font=font(FONT_REG, int(21 * s)), fill=hex_rgb(MUTED), anchor="mm")
    y += int(58 * s)

    # Message bubbles
    def bubble(lines: list[str], outgoing: bool, status: str = "") -> None:
        nonlocal y
        bf = font(FONT_REG, int(27 * s))
        max_tw = max(int(draw.textlength(ln, font=bf)) for ln in lines)
        bw = min(int((x1 - x0 - pad * 2) * 0.82), max_tw + int(56 * s))
        bh = int((len(lines) * 38 + (34 if status else 12) + 28) * s)
        bx0 = x1 - pad - bw if outgoing else x0 + pad
        bx1 = bx0 + bw
        fill = hex_rgb(MINT if outgoing else SURFACE)
        tcol = hex_rgb(ON_MINT if outgoing else TEXT)
        draw.rounded_rectangle([bx0, y, bx1, y + bh], radius=int(26 * s), fill=fill)
        ty = y + int(28 * s)
        for ln in lines:
            draw.text((bx0 + int(28 * s), ty), ln, font=bf, fill=tcol, anchor="lm")
            ty += int(38 * s)
        if status:
            draw.text((bx1 - int(24 * s), y + bh - int(18 * s)), status, font=font(FONT_REG, int(18 * s)), fill=hex_rgb("#194136"), anchor="rm")
        y += bh + int(22 * s)

    bubble(["Hey — are we still meeting", "at the studio at 6?"], outgoing=False)
    bubble(["Yes, just heading out now."], outgoing=True, status="Delivered")
    bubble(["Sending the address as a", "view-once photo."], outgoing=False)

    # View-once card bubble
    vw = int((x1 - x0 - pad * 2) * 0.72)
    vh = int(86 * s)
    draw.rounded_rectangle([x0 + pad, y, x0 + pad + vw, y + vh], radius=int(24 * s), fill=hex_rgb(SURFACE), outline=hex_rgb(MINT_BORDER), width=2)
    draw.rounded_rectangle([x0 + pad + int(18 * s), y + int(18 * s), x0 + pad + vw - int(18 * s), y + vh - int(18 * s)], radius=int(16 * s), fill=hex_rgb(MINT))
    draw.text((x0 + pad + vw // 2, y + vh // 2), "Open photo  ·  10s", font=font(FONT_BOLD, int(24 * s)), fill=hex_rgb(ON_MINT), anchor="mm")
    y += vh + int(22 * s)

    bubble(["Got it. See you soon!"], outgoing=True, status="Delivered")

    # Composer
    cy0 = y1 - int(86 * s)
    draw.rounded_rectangle([x0 + pad, cy0, x0 + pad + int(68 * s), cy0 + int(68 * s)], radius=int(22 * s), fill=hex_rgb(RAISED))
    draw.text((x0 + pad + int(34 * s), cy0 + int(34 * s)), "+", font=font(FONT_BOLD, int(36 * s)), fill=hex_rgb(TEXT), anchor="mm")
    send_w = int(124 * s)
    draw.rounded_rectangle([x0 + pad + int(82 * s), cy0, x1 - pad - send_w - int(14 * s), cy0 + int(68 * s)], radius=int(34 * s), fill=hex_rgb(SURFACE))
    draw.text((x0 + pad + int(116 * s), cy0 + int(34 * s)), "Message", font=font(FONT_REG, int(26 * s)), fill=hex_rgb(MUTED), anchor="lm")
    draw.rounded_rectangle([x1 - pad - send_w, cy0, x1 - pad, cy0 + int(68 * s)], radius=int(34 * s), fill=hex_rgb(MINT))
    draw.text((x1 - pad - send_w // 2, cy0 + int(34 * s)), "Send", font=font(FONT_BOLD, int(26 * s)), fill=hex_rgb(ON_MINT), anchor="mm")
    return img


def slide_inbox(w: int, h: int) -> Image.Image:
    s = w / 1080.0
    img = make_canvas(w, h, 0.22)
    draw = ImageDraw.Draw(img)
    top = draw_header(draw, w, s, "ZERO PHONE OR EMAIL", "No directory. No noise.", "Only people you personally invite can reach you.")
    margin = int(108 * s)
    inner = draw_phone_frame(img, (margin, top, w - margin, h - int(72 * s)), s)
    draw = ImageDraw.Draw(img)
    x0, _, x1, y1 = inner
    pad = int(34 * s)
    y = draw_app_topbar(draw, inner, s, "seyru", "Privacy   Lock now")

    draw.text((x0 + pad, y + int(24 * s)), "Chats", font=font(FONT_BOLD, int(52 * s)), fill=hex_rgb(TEXT), anchor="lm")
    draw.text((x0 + pad, y + int(76 * s)), "Device lock on", font=font(FONT_REG, int(24 * s)), fill=hex_rgb(MUTED), anchor="lm")
    y += int(124 * s)

    rows = [
        ("M", "Mira Rao", "Encrypted message", True, "#205B4F"),
        ("K", "Kabir Sen", "View-once photo", True, "#1F4452"),
        ("A", "Ananya Verma", "No unread messages", False, "#3B395B"),
        ("D", "Dev Kulkarni", "Voice note", False, "#4D3B2A"),
    ]
    for init, name, sub, unread, av_col in rows:
        rh = int(126 * s)
        draw.ellipse([x0 + pad, y + int(18 * s), x0 + pad + int(86 * s), y + int(104 * s)], fill=hex_rgb(av_col), outline=hex_rgb(MINT_BORDER), width=2)
        draw.text((x0 + pad + int(43 * s), y + int(61 * s)), init, font=font(FONT_BOLD, int(34 * s)), fill=hex_rgb(TEXT), anchor="mm")
        draw.text((x0 + pad + int(112 * s), y + int(44 * s)), name, font=font(FONT_BOLD, int(29 * s)), fill=hex_rgb(TEXT), anchor="lm")
        draw.text((x0 + pad + int(112 * s), y + int(82 * s)), sub, font=font(FONT_REG, int(24 * s)), fill=hex_rgb(MUTED), anchor="lm")
        if unread:
            pw = int(84 * s)
            ph = int(38 * s)
            draw.rounded_rectangle([x1 - pad - pw - int(28 * s), y + int(42 * s), x1 - pad - int(28 * s), y + int(42 * s) + ph], radius=ph // 2, fill=hex_rgb(MINT_SUBTLE), outline=hex_rgb(MINT_BORDER), width=2)
            draw.text((x1 - pad - pw // 2 - int(28 * s), y + int(61 * s)), "New", font=font(FONT_BOLD, int(20 * s)), fill=hex_rgb(MINT), anchor="mm")
        draw.text((x1 - pad, y + int(61 * s)), "›", font=font(FONT_REG, int(36 * s)), fill=hex_rgb(MUTED), anchor="rm")
        y += rh
        draw.line([(x0 + pad, y), (x1 - pad, y)], fill=hex_rgb(DIVIDER), width=2)

    # Bottom Add by QR CTA
    cy0 = y1 - int(96 * s)
    draw.rounded_rectangle([x0 + pad, cy0, x1 - pad, cy0 + int(76 * s)], radius=int(24 * s), fill=hex_rgb(MINT))
    draw.text(((x0 + x1) // 2, cy0 + int(38 * s)), "+ Add by QR", font=font(FONT_BOLD, int(30 * s)), fill=hex_rgb(ON_MINT), anchor="mm")
    return img


def slide_privacy(w: int, h: int) -> Image.Image:
    s = w / 1080.0
    img = make_canvas(w, h, 0.24)
    draw = ImageDraw.Draw(img)
    top = draw_header(draw, w, s, "PRIVACY MODES", "You choose how private.", "Switch between Standard, High, or Maximum anytime.")
    margin = int(108 * s)
    inner = draw_phone_frame(img, (margin, top, w - margin, h - int(72 * s)), s)
    draw = ImageDraw.Draw(img)
    x0, _, x1, _ = inner
    pad = int(34 * s)
    y = draw_app_topbar(draw, inner, s, "‹  Settings", "Lock now")

    draw.text((x0 + pad, y + int(24 * s)), "Privacy", font=font(FONT_BOLD, int(48 * s)), fill=hex_rgb(TEXT), anchor="lm")
    y += int(76 * s)

    cards = [
        ("Standard", "RECOMMENDED", "Device lock on launch & switch.\nScreenshot blocking and auto-clear.", True),
        ("High", "", "Strict relay-only voice & video calls\nto help hide your IP address.", False),
        ("Maximum", "", "Live-only delivery, view-once media,\nand 60-second active sessions.", False),
    ]
    for title, badge, desc, active in cards:
        ch = int(196 * s)
        draw.rounded_rectangle(
            [x0 + pad, y, x1 - pad, y + ch],
            radius=int(26 * s),
            fill=hex_rgb(SURFACE),
            outline=hex_rgb(MINT if active else DIVIDER),
            width=3 if active else 2,
        )
        draw.text((x0 + pad + int(28 * s), y + int(46 * s)), title, font=font(FONT_BOLD, int(31 * s)), fill=hex_rgb(TEXT), anchor="lm")
        if badge:
            bf = font(FONT_BOLD, int(19 * s))
            bw = int(draw.textlength(badge, font=bf)) + int(28 * s)
            draw.rounded_rectangle([x1 - pad - bw - int(24 * s), y + int(26 * s), x1 - pad - int(24 * s), y + int(62 * s)], radius=int(18 * s), fill=hex_rgb(MINT))
            draw.text((x1 - pad - bw // 2 - int(24 * s), y + int(44 * s)), badge, font=bf, fill=hex_rgb(ON_MINT), anchor="mm")
        dy = y + int(98 * s)
        for line in desc.split("\n"):
            draw.text((x0 + pad + int(28 * s), dy), line, font=font(FONT_REG, int(24 * s)), fill=hex_rgb(MUTED), anchor="lm")
            dy += int(34 * s)
        y += ch + int(24 * s)

    # Device lock info bar
    ch = int(152 * s)
    draw.rounded_rectangle([x0 + pad, y, x1 - pad, y + ch], radius=int(24 * s), fill=hex_rgb(MINT_SUBTLE), outline=hex_rgb(MINT_BORDER), width=2)
    draw.text((x0 + pad + int(28 * s), y + int(44 * s)), "Device lock", font=font(FONT_BOLD, int(28 * s)), fill=hex_rgb(TEXT), anchor="lm")
    draw.text((x1 - pad - int(28 * s), y + int(44 * s)), "Ready", font=font(FONT_BOLD, int(24 * s)), fill=hex_rgb(MINT), anchor="rm")
    draw.text((x0 + pad + int(28 * s), y + int(94 * s)), "Uses your phone's built-in biometrics", font=font(FONT_REG, int(23 * s)), fill=hex_rgb(MUTED), anchor="lm")
    draw.text((x0 + pad + int(28 * s), y + int(124 * s)), "or passcode automatically.", font=font(FONT_REG, int(23 * s)), fill=hex_rgb(MUTED), anchor="lm")
    return img


def slide_photo(w: int, h: int) -> Image.Image:
    s = w / 1080.0
    img = make_canvas(w, h, 0.18)
    draw = ImageDraw.Draw(img)
    top = draw_header(draw, w, s, "VIEW-ONCE MEDIA", "Share a moment once.", "Encrypted photo delivery that closes after viewing.")
    margin = int(108 * s)
    inner = draw_phone_frame(img, (margin, top, w - margin, h - int(72 * s)), s)
    draw = ImageDraw.Draw(img)
    x0, _, x1, y1 = inner
    pad = int(34 * s)
    y = draw_app_topbar(draw, inner, s, "‹  Close", "10s left")

    # Silk user content photo inside rounded frame
    px0, py0, px1, py1 = x0 + pad, y + int(22 * s), x1 - pad, y1 - int(154 * s)
    silk = Image.open(ROOT / "design" / "silk.png").convert("RGB")
    fw, fh = px1 - px0, py1 - py0
    scale = max(fw / silk.width, fh / silk.height)
    sw, sh = int(silk.width * scale), int(silk.height * scale)
    silk = silk.resize((sw, sh), Image.LANCZOS).crop((max(0, sw - fw - int(40 * s)), (sh - fh) // 2, max(0, sw - fw - int(40 * s)) + fw, (sh - fh) // 2 + fh))
    mask = Image.new("L", (fw, fh), 0)
    ImageDraw.Draw(mask).rounded_rectangle([0, 0, fw, fh], radius=int(32 * s), fill=255)
    img.paste(silk, (px0, py0), mask)

    draw = ImageDraw.Draw(img)
    # Top view-once badge
    draw.rounded_rectangle([px0 + int(22 * s), py0 + int(22 * s), px0 + int(198 * s), py0 + int(68 * s)], radius=int(23 * s), fill=hex_rgb(INK), outline=hex_rgb(MINT_BORDER), width=2)
    draw.text((px0 + int(110 * s), py0 + int(45 * s)), "View once · 10s", font=font(FONT_BOLD, int(20 * s)), fill=hex_rgb(MINT), anchor="mm")

    draw.text(((x0 + x1) // 2, y1 - int(94 * s)), "Never saved to device gallery.", font=font(FONT_BOLD, int(26 * s)), fill=hex_rgb(TEXT), anchor="mm")
    draw.text(((x0 + x1) // 2, y1 - int(54 * s)), "Closes automatically on exit or lock.", font=font(FONT_REG, int(23 * s)), fill=hex_rgb(MUTED), anchor="mm")
    return img


def slide_pairing(w: int, h: int) -> Image.Image:
    s = w / 1080.0
    img = make_canvas(w, h, 0.24)
    draw = ImageDraw.Draw(img)
    top = draw_header(draw, w, s, "IN-PERSON OR GALLERY", "Pair with a QR code.", "Scan live with your camera or pick a saved QR photo.")
    margin = int(108 * s)
    inner = draw_phone_frame(img, (margin, top, w - margin, h - int(72 * s)), s)
    draw = ImageDraw.Draw(img)
    x0, _, x1, _ = inner
    pad = int(34 * s)
    y = draw_app_topbar(draw, inner, s, "‹  Add contact", "Lock now")

    # Card
    cx0, cy0, cx1, cy1 = x0 + pad, y + int(26 * s), x1 - pad, y + int(820 * s)
    draw.rounded_rectangle([cx0, cy0, cx1, cy1], radius=int(32 * s), fill=hex_rgb(SURFACE), outline=hex_rgb(MINT_BORDER), width=2)
    draw.text((cx0 + int(32 * s), cy0 + int(56 * s)), "Pair in person", font=font(FONT_BOLD, int(38 * s)), fill=hex_rgb(TEXT), anchor="lm")
    draw.text((cx0 + int(32 * s), cy0 + int(106 * s)), "Show your code, scan live, or", font=font(FONT_REG, int(25 * s)), fill=hex_rgb(MUTED), anchor="lm")
    draw.text((cx0 + int(32 * s), cy0 + int(140 * s)), "pick a QR picture sent to you.", font=font(FONT_REG, int(25 * s)), fill=hex_rgb(MUTED), anchor="lm")

    # Stylized synthetic (non-scannable) geometric reticle icon
    qx = (cx0 + cx1) // 2
    qy = cy0 + int(340 * s)
    qs = int(130 * s)
    draw.rounded_rectangle([qx - qs, qy - qs, qx + qs, qy + qs], radius=int(32 * s), fill=hex_rgb(INK), outline=hex_rgb(MINT), width=max(4, int(5 * s)))
    # Corner finders
    for fx, fy in [(-1, -1), (1, -1), (-1, 1)]:
        bx0 = qx + fx * int(74 * s) - int(28 * s)
        by0 = qy + fy * int(74 * s) - int(28 * s)
        draw.rounded_rectangle([bx0, by0, bx0 + int(56 * s), by0 + int(56 * s)], radius=int(10 * s), outline=hex_rgb(MINT), width=max(3, int(4 * s)))
        draw.rounded_rectangle([bx0 + int(15 * s), by0 + int(15 * s), bx0 + int(41 * s), by0 + int(41 * s)], radius=int(5 * s), fill=hex_rgb(MINT))
    # Decorative center dot cluster
    for dx, dy in [(36, 36), (72, 36), (36, 72), (72, 72), (54, 54)]:
        draw.ellipse([qx + int(dx * s) - int(8 * s), qy + int(dy * s) - int(8 * s), qx + int(dx * s) + int(8 * s), qy + int(dy * s) + int(8 * s)], fill=hex_rgb(MINT_BORDER))

    # Action buttons
    bw = cx1 - cx0 - int(64 * s)
    by = cy0 + int(516 * s)
    for label, primary in [("Show my QR code", True), ("Scan a QR code", False), ("Choose QR from gallery", False)]:
        draw.rounded_rectangle([cx0 + int(32 * s), by, cx0 + int(32 * s) + bw, by + int(76 * s)], radius=int(22 * s), fill=hex_rgb(MINT if primary else RAISED))
        draw.text((qx, by + int(38 * s)), label, font=font(FONT_BOLD, int(26 * s)), fill=hex_rgb(ON_MINT if primary else TEXT), anchor="mm")
        by += int(94 * s)
    return img


def slide_lock(w: int, h: int) -> Image.Image:
    s = w / 1080.0
    img = make_canvas(w, h, 0.28)
    draw = ImageDraw.Draw(img)
    top = draw_header(draw, w, s, "SYSTEM DEVICE LOCK", "Hidden when you step away.", "Locks instantly on switch with zero previews.")
    margin = int(108 * s)
    inner = draw_phone_frame(img, (margin, top, w - margin, h - int(72 * s)), s)
    draw = ImageDraw.Draw(img)
    x0, _, x1, y1 = inner
    pad = int(34 * s)
    y = draw_app_topbar(draw, inner, s, "seyru", "Locked")

    cx = (x0 + x1) // 2
    cy = y + int(280 * s)
    r = int(124 * s)
    draw.ellipse([cx - r, cy - r, cx + r, cy + r], fill=hex_rgb(MINT_SUBTLE), outline=hex_rgb(MINT_BORDER), width=3)
    icon = load_icon(int(128 * s))
    mask = Image.new("L", icon.size, 0)
    ImageDraw.Draw(mask).rounded_rectangle([0, 0, icon.width, icon.height], radius=int(32 * s), fill=255)
    img.paste(icon, (cx - icon.width // 2, cy - icon.height // 2), mask)

    draw = ImageDraw.Draw(img)
    draw.text((cx, cy + r + int(68 * s)), "Chats hidden", font=font(FONT_BOLD, int(48 * s)), fill=hex_rgb(TEXT), anchor="mm")
    draw.text((cx, cy + r + int(128 * s)), "Unlock with your device lock or", font=font(FONT_REG, int(26 * s)), fill=hex_rgb(MUTED), anchor="mm")
    draw.text((cx, cy + r + int(166 * s)), "biometrics to open conversations.", font=font(FONT_REG, int(26 * s)), fill=hex_rgb(MUTED), anchor="mm")

    by = y1 - int(188 * s)
    draw.rounded_rectangle([x0 + pad, by, x1 - pad, by + int(82 * s)], radius=int(24 * s), fill=hex_rgb(MINT))
    draw.text((cx, by + int(41 * s)), "Unlock", font=font(FONT_BOLD, int(30 * s)), fill=hex_rgb(ON_MINT), anchor="mm")
    draw.text((cx - int(120 * s), y1 - int(66 * s)), "Privacy settings", font=font(FONT_BOLD, int(24 * s)), fill=hex_rgb(MUTED), anchor="mm")
    draw.text((cx + int(120 * s), y1 - int(66 * s)), "Recovery help", font=font(FONT_BOLD, int(24 * s)), fill=hex_rgb(MUTED), anchor="mm")
    return img


def save_rgb(img: Image.Image, path: Path) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    rgb = img.convert("RGB")
    rgb.save(path, format="PNG", optimize=True)
    print(f"Saved {path.relative_to(ROOT)} ({rgb.size[0]}x{rgb.size[1]}, {path.stat().st_size // 1024} KB)")


def main() -> None:
    phone_specs = [
        ("01-chat.png", slide_chat),
        ("02-inbox.png", slide_inbox),
        ("03-privacy.png", slide_privacy),
        ("04-photo.png", slide_photo),
        ("05-pairing.png", slide_pairing),
        ("06-lock.png", slide_lock),
    ]
    for name, fn in phone_specs:
        save_rgb(fn(1080, 1920), OUT_PHONE / name)

    for name, fn in [("01-chat.png", slide_chat), ("02-privacy.png", slide_privacy)]:
        save_rgb(fn(1200, 1920), OUT_TAB7 / name)
        save_rgb(fn(1600, 2560), OUT_TAB10 / name)


if __name__ == "__main__":
    main()
