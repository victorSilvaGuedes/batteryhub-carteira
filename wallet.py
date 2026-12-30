import json
import mmap
import os
import sys
import threading
import time
import urllib.request
import webbrowser
from datetime import datetime
from PIL import Image, ImageDraw, ImageFont

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
PERSISTENT_DIR = os.path.join(
    os.environ.get("LOCALAPPDATA") or BASE_DIR,
    "BatteryHub-Carteira",
)
CONFIG_PATHS = [
    os.path.join(BASE_DIR, "config.local.json"),
    os.path.join(PERSISTENT_DIR, "config.local.json"),
]
CACHE_PATH = os.path.join(PERSISTENT_DIR, "cache.json")
LEGACY_CACHE_PATH = os.path.join(BASE_DIR, "cache.json")
SETTINGS_PATH = os.path.join(PERSISTENT_DIR, "settings.ini")
LOCAL_SETTINGS_PATH = os.path.join(BASE_DIR, "settings.ini")
DEFAULT_SETTINGS = {
    "ShowInvestments": "1",
    "ShowInvestmentDetails": "1",
}
DEFAULT_OPEN_URL = "https://passport.pluggy.ai/insights"
POLL_SECONDS = 900  # 15 min
MAX_PIXELS = 1_048_576
MMAP_SIZE = 4 << 20

state_lock = threading.Lock()
state = {
    "summary": None,
    "investments": None,
    "show_values": True,
    "settings": dict(DEFAULT_SETTINGS),
    "look": 1,
    "error": None,
}
memory_maps = {}
wake_event = threading.Event()


def emit(obj):
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def log(msg):
    emit({"log": str(msg)})


def load_config():
    for path in CONFIG_PATHS:
        if not os.path.exists(path):
            continue
        try:
            with open(path, "r", encoding="utf-8-sig") as f:
                cfg = json.load(f)
            if cfg.get("worker_url") and cfg.get("widget_token"):
                return cfg
        except Exception as exc:
            print(f"config error ({path}): {exc}", file=sys.stderr, flush=True)
    return None


def load_cache():
    for path in (CACHE_PATH, LEGACY_CACHE_PATH):
        if not os.path.exists(path):
            continue
        try:
            with open(path, "r", encoding="utf-8") as f:
                cached = json.load(f)
            with state_lock:
                state["summary"] = cached.get("summary")
                state["investments"] = cached.get("investments")
            return
        except Exception:
            pass


def load_settings():
    cfg = dict(DEFAULT_SETTINGS)
    for path in (SETTINGS_PATH, LOCAL_SETTINGS_PATH):
        if not os.path.exists(path):
            continue
        try:
            with open(path, "r", encoding="utf-8") as f:
                for line in f:
                    line = line.rstrip("\n")
                    if "=" in line:
                        k, v = line.split("=", 1)
                        cfg[k.strip()] = v.strip()
            break
        except Exception as exc:
            print(f"settings read error ({path}): {exc}", file=sys.stderr, flush=True)
    return cfg


def save_settings(cfg):
    content = "".join(f"{k}={v}\n" for k, v in cfg.items())
    for path in (SETTINGS_PATH, LOCAL_SETTINGS_PATH):
        try:
            os.makedirs(os.path.dirname(path), exist_ok=True)
            with open(path, "w", encoding="utf-8") as f:
                f.write(content)
        except Exception as exc:
            print(f"settings write error ({path}): {exc}", file=sys.stderr, flush=True)


def save_cache(summary, investments):
    try:
        os.makedirs(os.path.dirname(CACHE_PATH), exist_ok=True)
        with open(CACHE_PATH, "w", encoding="utf-8") as f:
            json.dump({"summary": summary, "investments": investments}, f, ensure_ascii=False)
    except Exception as exc:
        print(f"cache write error: {exc}", file=sys.stderr, flush=True)


def fetch_json(url, token):
    req = urllib.request.Request(
        url,
        headers={
            "X-Widget-Token": token,
            "User-Agent": "BatteryHub-Carteira/1.0",
        },
    )
    with urllib.request.urlopen(req, timeout=15) as resp:
        return json.loads(resp.read().decode("utf-8"))


def poll_loop():
    load_cache()
    while True:
        cfg = load_config()
        if not cfg:
            with state_lock:
                state["error"] = "config.local.json ausente"
                state["look"] += 1
            emit({"redraw": True})
            wake_event.wait(30)
            wake_event.clear()
            continue

        base = cfg["worker_url"].rstrip("/")
        token = cfg["widget_token"]
        try:
            summary = fetch_json(f"{base}/summary", token)
            investments = fetch_json(f"{base}/investments", token)
            with state_lock:
                state["summary"] = summary
                state["investments"] = investments
                state["error"] = None
                state["look"] += 1
            save_cache(summary, investments)
            emit({"readings": [{"widget": "wallet", "text": "", "label": "", "hot": has_alert(summary), "click": "open"}]})
            emit({"redraw": True})
            wait_sec = POLL_SECONDS
        except Exception as exc:
            with state_lock:
                if not state["summary"]:
                    state["error"] = f"Erro de rede: {exc}"
                state["look"] += 1
            log(f"Falha ao consultar Worker: {exc}")
            emit({"redraw": True})
            wait_sec = 60

        wake_event.wait(wait_sec)
        wake_event.clear()


def icon_font_load(size):
    for path in (
        "C:\\Windows\\Fonts\\SegoeIcons.ttf",
        "C:\\Windows\\Fonts\\segmdl2.ttf",
    ):
        try:
            return ImageFont.truetype(path, max(8, int(round(size))))
        except OSError:
            continue
    return None


def fmt_mmyy(iso):
    if not iso:
        return ""
    parts = str(iso)[:10].split("-")
    return f"{parts[1]}/{parts[0][-2:]}" if len(parts) == 3 else ""


def truncate_text(draw, text, font, max_w):
    s = str(text or "")
    if not s:
        return ""
    if draw.textlength(s, font=font) <= max_w:
        return s
    ell = "…"
    lo, hi = 0, len(s)
    while lo < hi:
        mid = (lo + hi + 1) // 2
        if draw.textlength(s[:mid] + ell, font=font) <= max_w:
            lo = mid
        else:
            hi = mid - 1
    return (s[:lo].rstrip() + ell) if lo > 0 else ell


def font_load(size, bold=False):
    candidates = (
        ["segoeuib.ttf", "arialbd.ttf", "C:\\Windows\\Fonts\\segoeuib.ttf"]
        if bold
        else ["segoeui.ttf", "arial.ttf", "C:\\Windows\\Fonts\\segoeui.ttf"]
    )
    for path in candidates:
        try:
            return ImageFont.truetype(path, max(8, int(round(size))))
        except OSError:
            continue
    return ImageFont.load_default()


def fmt_brl(val):
    try:
        n = float(val or 0)
    except (TypeError, ValueError):
        n = 0.0
    sign = "-" if n < 0 else ""
    s = f"{abs(n):,.2f}".replace(",", "X").replace(".", ",").replace("X", ".")
    return f"{sign}R$ {s}"


def fmt_brl_int(val):
    try:
        n = float(val or 0)
    except (TypeError, ValueError):
        n = 0.0
    s = f"{int(round(abs(n))):,}".replace(",", ".")
    return f"R$ {s}"


def fmt_ddmm(iso):
    if not iso:
        return "—"
    parts = str(iso)[:10].split("-")
    return f"{parts[2]}/{parts[1]}" if len(parts) == 3 else "—"


def fmt_sync_label(summary, investments):
    ref = (summary or {}).get("lastSyncAt") or (investments or {}).get("lastSyncAt") or (summary or {}).get("updatedAt")
    if not ref:
        return ""
    try:
        dt = datetime.fromisoformat(str(ref).replace("Z", "+00:00")).astimezone()
        now = datetime.now().astimezone()
        if dt.date() == now.date():
            return f"Atual. {dt.strftime('%H:%M')}"
        return f"Atual. {dt.strftime('%d/%m %H:%M')}"
    except Exception:
        return ""


def parse_hex_rgb(hex_str, fallback=(244, 244, 245)):
    h = str(hex_str or "").strip().lstrip("#")
    if len(h) == 6:
        try:
            return (int(h[0:2], 16), int(h[2:4], 16), int(h[4:6], 16))
        except ValueError:
            return fallback
    return fallback


def parse_bgr_palette(colours_str, light):
    if light:
        pal = {
            "panel": (244, 241, 234),
            "text": (23, 22, 20),
            "dim": (103, 98, 88),
            "stroke": (224, 218, 208),
            "accent": (6, 118, 71),
            "blue": (0, 130, 200),
            "red": (180, 35, 24),
            "track": (212, 207, 198),
            "green": (6, 118, 71),
        }
    else:
        pal = {
            "panel": (17, 18, 21),
            "text": (244, 244, 245),
            "dim": (148, 152, 163),
            "stroke": (35, 38, 46),
            "accent": (52, 211, 153),
            "blue": (0, 158, 227),
            "red": (248, 113, 113),
            "track": (52, 56, 66),
            "green": (52, 211, 153),
        }

    parts = [p.strip() for p in str(colours_str or "").split(",") if p.strip()]
    keys = ["panel", "text", "dim", "stroke", "accent", "blue", "red", "track"]
    for i, key in enumerate(keys):
        if i >= len(parts):
            break
        raw = parts[i].lower().replace("0x", "")
        if len(raw) == 6:
            try:
                bgr = int(raw, 16)
                b = (bgr >> 16) & 0xFF
                g = (bgr >> 8) & 0xFF
                r = bgr & 0xFF
                pal[key] = (r, g, b)
            except ValueError:
                pass
    return pal


def has_alert(summary):
    if not summary:
        return False
    for c in summary.get("cards") or []:
        if c.get("error"):
            return True
        days = c.get("daysUntilDue")
        amt = float(c.get("billAmount") or 0)
        if amt > 0 and days is not None and days <= 2:
            return True
        used = c.get("usedPct")
        if used is not None and float(used) >= 80:
            return True
    return False


def draw_wallet_glyph(draw, x, y, size, color, stroke):
    body_top = y + size * 0.22
    body_bot = y + size * 0.86
    body_left = x + size * 0.08
    body_right = x + size * 0.92
    r = size * 0.14
    # Outer wallet body
    draw.rounded_rectangle([body_left, body_top, body_right, body_bot], radius=r, outline=color, width=stroke)
    # Top flap line
    flap_y = y + size * 0.14
    draw.line([(body_left + r * 0.8, body_top), (body_right - size * 0.14, flap_y)], fill=color, width=stroke)
    # Card pocket / clasp
    clasp_l = body_right - size * 0.30
    clasp_t = y + size * 0.44
    clasp_b = y + size * 0.64
    draw.rounded_rectangle(
        [clasp_l, clasp_t, body_right, clasp_b],
        radius=size * 0.07,
        outline=color,
        width=max(1, int(stroke * 0.9)),
    )
    dot_r = max(1, stroke * 0.65)
    cx = clasp_l + (body_right - clasp_l) * 0.38
    cy = (clasp_t + clasp_b) / 2
    draw.ellipse([cx - dot_r, cy - dot_r, cx + dot_r, cy + dot_r], fill=color)


def make_wallet_pixel_16(fg, n=16):
    # Exact replica of BatteryHub's official addons/components/src/icon.rs renderer:
    # 4x4 subpixel coverage sampling in (0..1, 0..1) with line = max(1.25 / n, 0.075).
    sub = 4
    line = max(1.25 / n, 0.075)

    def inside(x, y, x0, y0, x1, y1):
        return x0 <= x < x1 and y0 <= y < y1

    def frame(x, y, x0, y0, x1, y1):
        return inside(x, y, x0, y0, x1, y1) and not inside(x, y, x0 + line, y0 + line, x1 - line, y1 - line)

    def ink(x, y):
        # Wallet body matching official GPU (0.02..0.98, 0.24..0.74) & RAM (0.02..0.98, 0.26..0.74)
        body = frame(x, y, 0.02, 0.22, 0.98, 0.78)
        # Right clasp pocket + dot
        clasp = frame(x, y, 0.64, 0.40, 0.98, 0.62)
        dot = inside(x, y, 0.74, 0.47, 0.84, 0.55)
        return body or clasp or dot

    img = Image.new("RGBA", (n, n), (0, 0, 0, 0))
    px = img.load()
    r, g, b = fg[0], fg[1], fg[2]
    for py in range(n):
        for pxx in range(n):
            hit = 0
            for sy in range(sub):
                y = (py + (sy + 0.5) / sub) / n
                for sx in range(sub):
                    x = (pxx + (sx + 0.5) / sub) / n
                    if ink(x, y):
                        hit += 1
            if hit:
                px[pxx, py] = (r, g, b, (hit * 255) // (sub * sub))
    return img


def render_taskbar_icon(h_px, scale, light, alert, mono=False):
    h = max(16, int(h_px) or int(round(36 * scale)))
    w = int(round(h * 1.0))
    fg = (255, 255, 255, 255) if mono else ((28, 28, 30, 255) if light else (244, 244, 245, 255))

    img = make_wallet_pixel_16(fg, n=h)
    if w != h:
        img = img.resize((w, h), Image.Resampling.LANCZOS)

    if alert and not mono:
        draw = ImageDraw.Draw(img)
        dr = max(2, int(round(h * 0.14)))
        dx = w - dr - 1
        dy = dr + 1
        bg_ring = (244, 241, 234, 255) if light else (20, 22, 26, 255)
        draw.ellipse([dx - dr - 1, dy - dr - 1, dx + dr + 1, dy + dr + 1], fill=bg_ring)
        draw.ellipse([dx - dr, dy - dr, dx + dr, dy + dr], fill=(248, 113, 113, 255))
    return img


def short_bank_name(name):
    return str(name or "").split("(", 1)[0].strip()


def draw_text_right(draw, x_right, y, text, font, fill):
    bbox = draw.textbbox((0, 0), text, font=font)
    tw = bbox[2] - bbox[0]
    draw.text((x_right - tw, y), text, font=font, fill=fill)


def draw_text_center(draw, cx, y, text, font, fill):
    bbox = draw.textbbox((0, 0), text, font=font)
    tw = bbox[2] - bbox[0]
    draw.text((cx - tw / 2, y), text, font=font, fill=fill)


def render_card(scale, light, colours_str, summary, investments, show_values, error, settings=None):
    cfg_set = settings or DEFAULT_SETTINGS
    show_inv_section = cfg_set.get("ShowInvestments", "1") != "0"
    show_inv_details = show_inv_section and cfg_set.get("ShowInvestmentDetails", "1") != "0"

    pal = parse_bgr_palette(colours_str, light)
    panel = (*pal["panel"], 255)
    text = (*pal["text"], 255)
    dim = (*pal["dim"], 255)
    stroke = (*pal["stroke"], 255)
    red = (*pal["red"], 255)
    green = (*pal["green"], 255)
    track = (*pal["track"], 255)

    inv_items = ((investments or {}).get("items") or []) if show_inv_section else []
    visible_inv = inv_items[:6] if show_inv_details else []
    has_inv = bool(inv_items)
    inv_row_h_pt = 42

    w_pt = 392
    ss = 2
    s = scale * ss
    W = int(round(w_pt * s))
    pad = int(round(16 * s))
    line_w = max(1, int(round(1 * s)))

    f_hdr_lbl = font_load(11.5 * s, bold=False)
    f_hdr_val = font_load(21.0 * s, bold=True)
    f_meta = font_load(10.5 * s, bold=False)
    f_bank = font_load(13.5 * s, bold=True)
    f_row_lbl = font_load(11.5 * s, bold=False)
    f_row_val = font_load(12.5 * s, bold=True)
    f_small = font_load(10.5 * s, bold=False)
    f_small_b = font_load(11.0 * s, bold=True)
    f_inv_name = font_load(11.5 * s, bold=True)
    f_inv_sub = font_load(10.5 * s, bold=False)

    # Scratch draw for exact ink metrics before sizing final canvas H
    measure_img = Image.new("RGBA", (1, 1), (0, 0, 0, 0))
    m_draw = ImageDraw.Draw(measure_img)

    if error and not summary:
        h_pt = 96
        H = int(round(h_pt * s))
        img = Image.new("RGBA", (W, H), (0, 0, 0, 0))
        draw = ImageDraw.Draw(img)
        draw.rounded_rectangle([0, 0, W - 1, H - 1], radius=int(round(12 * s)), fill=panel, outline=stroke, width=line_w)
        draw.text((pad, pad), "Carteira", font=f_hdr_val, fill=text)
        draw.text((pad, pad + int(30 * s)), error, font=f_row_lbl, fill=red)
        draw.text((pad, pad + int(52 * s)), "Crie config.local.json com worker_url e widget_token.", font=f_small, fill=dim)
        out_w, out_h = int(round(w_pt * scale)), int(round(h_pt * scale))
        return img.resize((out_w, out_h), Image.Resampling.LANCZOS)

    totals = (summary or {}).get("totals") or {}
    cards = ((summary or {}).get("cards") or [])[:4]
    inv_totals = (investments or {}).get("totals") or {}

    mask = (lambda val: "R$ •••") if not show_values else fmt_brl
    mask_int = (lambda val: "R$ •••") if not show_values else fmt_brl_int

    # Deterministic vertical layout with exact symmetric gaps
    hdr_lbl_bb = m_draw.textbbox((0, 0), "Saldo total", font=f_hdr_lbl)
    y = pad - hdr_lbl_bb[1]
    y_val = pad + (hdr_lbl_bb[3] - hdr_lbl_bb[1]) + int(5 * s)
    grid_top = y_val + int(34 * s)

    # Exact bank cell height (from bank title top to footer text ink bottom)
    bank_bb = m_draw.textbbox((0, 0), "Nubank", font=f_bank)
    foot_bb = m_draw.textbbox((0, 0), "32% usado", font=f_small)
    bar_h = max(3, int(round(4 * s)))
    # Offset inside cell from cy0 to footer ink bottom:
    # 24 + 23 + 17 + 23 + 17 + bar_h + 5 + foot_bb[3]
    cell_top_ink = bank_bb[1] - int(1 * s)
    cell_bot_ink = int(24 * s) + int(23 * s) + int(17 * s) + int(23 * s) + int(17 * s) + bar_h + int(5 * s) + foot_bb[3]
    bank_cell_h = cell_bot_ink - cell_top_ink

    grid_row_gap = int(round(10 * s))
    row0_top = grid_top + int(round(6 * s)) - cell_top_ink
    mid_y = (row0_top + cell_bot_ink) + grid_row_gap
    row1_top = mid_y + grid_row_gap - cell_top_ink
    grid_bot = (row1_top + cell_bot_ink) + (grid_row_gap if has_inv else 0)

    # Investimentos section vertical bounds
    inv_div_y = grid_bot
    inv_content_y = inv_div_y + int(round(10 * s))
    seg_h = max(4, int(round(4.5 * s)))
    inv_orig_y = inv_content_y + int(16 * s) + int(28 * s)
    inv_bar_y = inv_orig_y + (int(17 * s) if inv_totals.get("hasOriginalData") else 0)
    inv_list_start = inv_bar_y + seg_h + int(8 * s)

    name_bb = m_draw.textbbox((0, 0), "CDB", font=f_inv_name)
    sub_bb = m_draw.textbbox((0, 0), "130% CDI", font=f_inv_sub)
    name_h = name_bb[3] - name_bb[1]
    sub_h = sub_bb[3] - sub_bb[1]
    line_gap = int(round(4.5 * s))
    row_h_px = int(round(inv_row_h_pt * s))
    pad_y = max(int(round(4 * s)), (row_h_px - (name_h + line_gap + sub_h)) // 2)

    if not has_inv:
        last_ink_bottom = row1_top + cell_bot_ink
    elif show_inv_details and visible_inv:
        last_row_y = inv_list_start + (len(visible_inv) - 1) * row_h_px
        last_ink_bottom = last_row_y + pad_y + name_h + line_gap + sub_h
        if len(inv_items) > len(visible_inv):
            more_bb = m_draw.textbbox((0, 0), "+1 ativos", font=f_inv_sub)
            last_ink_bottom = inv_list_start + len(visible_inv) * row_h_px + int(3 * s) + (more_bb[3] - more_bb[1])
    else:
        last_ink_bottom = inv_bar_y + seg_h

    # Exact canvas height: bottom ink margin == top margin (pad = 16pt)
    H = last_ink_bottom + pad
    h_pt = H / s

    img = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    draw = ImageDraw.Draw(img)
    draw.rounded_rectangle([0, 0, W - 1, H - 1], radius=int(round(12 * s)), fill=panel, outline=stroke, width=line_w)

    # Header: Saldo total | Atual. HH:MM | Faturas a vencer
    draw.text((pad, y), "Saldo total", font=f_hdr_lbl, fill=dim)
    draw_text_right(draw, W - pad, y, "Faturas a vencer", f_hdr_lbl, dim)
    sync_txt = fmt_sync_label(summary, investments)
    if sync_txt:
        parts = sync_txt.split(" ", 1)
        draw_text_center(draw, W / 2, y + int(1 * s), parts[0], f_meta, dim)
        if len(parts) > 1:
            draw_text_center(draw, W / 2, y + int(14 * s), parts[1], f_meta, dim)

    draw.text((pad, y_val), mask(totals.get("bankBalance", 0)), font=f_hdr_val, fill=text)
    draw_text_right(draw, W - pad, y_val, mask(totals.get("billsTotal", 0)), f_hdr_val, text)

    # Subtle cross lines
    mid_x = W // 2
    v_bot = (grid_bot - int(4 * s)) if has_inv else (row1_top + cell_bot_ink)
    draw.line([(mid_x, grid_top + int(4 * s)), (mid_x, v_bot)], fill=stroke, width=line_w)
    draw.line([(pad, mid_y), (W - pad, mid_y)], fill=stroke, width=line_w)

    for idx, c in enumerate(cards):
        col = idx % 2
        row = idx // 2
        cx0 = pad if col == 0 else mid_x + int(12 * s)
        cx1 = (mid_x - int(12 * s)) if col == 0 else W - pad
        cy0 = row0_top if row == 0 else row1_top

        b_color = (*parse_hex_rgb(c.get("color")), 255)
        dot_r = int(round(5 * s))
        draw.ellipse([cx0, cy0 + int(4 * s), cx0 + dot_r * 2, cy0 + int(4 * s) + dot_r * 2], fill=b_color)
        draw.text((cx0 + dot_r * 2 + int(7 * s), cy0 - int(1 * s)), short_bank_name(c.get("name")), font=f_bank, fill=text)

        ry = cy0 + int(24 * s)
        is_aberta = c.get("billType") == "fechada" and (c.get("openBalance") or 0) > 0 and abs((c.get("openBalance") or 0) - (c.get("billAmount") or 0)) > 0.01
        sub_lbl = "Aberta" if is_aberta else "Saldo"
        sub_val = mask(c.get("openBalance", 0) if is_aberta else c.get("bankBalance", 0))
        sub_col = dim if is_aberta else text

        draw.text((cx0, ry), sub_lbl, font=f_row_lbl, fill=sub_col)
        draw_text_right(draw, cx1, ry - int(1 * s), sub_val, f_row_val, sub_col)

        ry += int(23 * s)
        bill_amt = float(c.get("billAmount") or 0)
        draw.text((cx0, ry), "Fatura", font=f_row_lbl, fill=text)
        draw_text_right(draw, cx1, ry - int(1 * s), mask(bill_amt), f_row_val, text if bill_amt > 0 else dim)

        ry += int(17 * s)
        draw.text((cx0, ry), "Vence em", font=f_row_lbl, fill=text)
        due_col = red if c.get("status") == "late" else text
        draw_text_right(draw, cx1, ry - int(1 * s), fmt_ddmm(c.get("dueDate")), f_row_val, due_col)

        # Total + progress bar + % / Disp. (strict top-down spacing, zero overlap)
        tot_y = ry + int(23 * s)
        bar_y = tot_y + int(17 * s)
        foot_y = bar_y + bar_h + int(5 * s)
        draw.text((cx0, tot_y), "Total", font=f_small, fill=dim)
        draw_text_right(draw, cx1, tot_y, mask(c.get("openBalance", 0)), f_small, dim)

        used_pct = max(0.0, min(100.0, float(c.get("usedPct") or 0.0)))
        is_high = used_pct >= 80
        draw.rounded_rectangle([cx0, bar_y, cx1, bar_y + bar_h], radius=bar_h // 2, fill=track)
        if used_pct > 0:
            fw = max(bar_h, int(round((cx1 - cx0) * used_pct / 100.0)))
            draw.rounded_rectangle([cx0, bar_y, cx0 + fw, bar_y + bar_h], radius=bar_h // 2, fill=red if is_high else b_color)

        draw.text((cx0, foot_y), f"{int(round(used_pct))}% usado", font=f_small, fill=red if is_high else dim)
        avail = c.get("availableLimit")
        if avail is not None:
            draw_text_right(draw, cx1, foot_y, f"Disp. {mask_int(avail)}", f_small, dim)

    # Investimentos footer block
    if has_inv:
        draw.line([(pad, inv_div_y), (W - pad, inv_div_y)], fill=stroke, width=line_w)
        iy = inv_content_y

        draw.text((pad, iy), "Total investido", font=f_hdr_lbl, fill=dim)
        profit = float(inv_totals.get("profitTotal") or 0)
        p_sign = "+" if profit >= 0 else ""
        p_col = green if profit >= 0 else red

        iy += int(16 * s)
        inv_total_str = mask(inv_totals.get("investedTotal", 0))
        draw.text((pad, iy), inv_total_str, font=f_hdr_val, fill=text)
        if inv_totals.get("hasProfitData"):
            prof_total_str = f"{p_sign}{mask(profit)}"
            draw_text_right(draw, W - pad, iy, prof_total_str, f_hdr_val, p_col)

        iy = inv_orig_y
        if inv_totals.get("hasOriginalData"):
            draw.text((pad, iy), f"Investido - {mask(inv_totals.get('originalTotal', 0))}", font=f_small, fill=dim)
            orig = float(inv_totals.get("originalTotal") or 0)
            pct = (profit / orig * 100) if orig > 0 else 0
            pct_str = f"Rendeu {'+' if pct >= 0 else ''}{pct:.2f}%".replace(".", ",")
            draw_text_right(draw, W - pad, iy, pct_str, f_small_b, p_col)

        # Segmented bar
        iy = inv_bar_y
        draw.rounded_rectangle([pad, iy, W - pad, iy + seg_h], radius=seg_h // 2, fill=track)
        total_w = W - pad * 2
        gap = max(2, int(round(2 * s)))
        cur_x = pad
        for it in inv_items:
            share = max(0.0, float(it.get("sharePct") or 0))
            if share <= 0:
                continue
            seg_w = max(seg_h, int(round((total_w - gap * max(0, len(inv_items) - 1)) * share / 100.0)))
            end_x = min(W - pad, cur_x + seg_w)
            seg_col = (*parse_hex_rgb(it.get("color")), 255)
            draw.rounded_rectangle([cur_x, iy, end_x, iy + seg_h], radius=seg_h // 2, fill=seg_col)
            cur_x = end_x + gap
            if cur_x >= W - pad:
                break

        # Individual investments list (symmetric vertical padding above title & below subtitle)
        if show_inv_details and visible_inv:
            ry = inv_list_start
            for idx_i, it in enumerate(visible_inv):
                if idx_i > 0:
                    draw.line([(pad + int(19 * s), ry), (W - pad, ry)], fill=stroke, width=line_w)
                name_y = ry + pad_y - name_bb[1]
                sub_y = ry + pad_y + name_h + line_gap - sub_bb[1]
                it_col = (*parse_hex_rgb(it.get("color")), 255)
                sq = int(round(11 * s))
                sq_y = ry + (row_h_px - sq) // 2
                draw.rounded_rectangle(
                    [pad, sq_y, pad + sq, sq_y + sq],
                    radius=int(round(3 * s)),
                    fill=it_col,
                )

                bal_str = mask(it.get("balance", 0))
                bal_w = draw.textlength(bal_str, font=f_inv_name)
                txt_x = pad + sq + int(9 * s)
                max_name_w = max(40 * s, (W - pad) - txt_x - bal_w - int(10 * s))
                name_str = truncate_text(draw, it.get("name") or it.get("bankName") or "Ativo", f_inv_name, max_name_w)
                draw.text((txt_x, name_y), name_str, font=f_inv_name, fill=text)
                draw_text_right(draw, W - pad, name_y, bal_str, f_inv_name, text)

                sub_parts = []
                if it.get("rateLabel"):
                    sub_parts.append(str(it["rateLabel"]))
                mmyy = fmt_mmyy(it.get("dueDate"))
                if mmyy:
                    sub_parts.append(f"Vence em {mmyy}")
                sub_str = " - ".join(sub_parts)
                it_profit = it.get("profit")
                prof_str = ""
                prof_col = dim
                if it_profit is not None:
                    pv = float(it_profit)
                    prof_str = f"{'+' if pv >= 0 else ''}{mask(pv)}"
                    prof_col = green if pv >= 0 else red
                prof_w = draw.textlength(prof_str, font=f_inv_sub) if prof_str else 0
                max_sub_w = max(40 * s, (W - pad) - txt_x - prof_w - int(8 * s))
                if sub_str:
                    draw.text((txt_x, sub_y), truncate_text(draw, sub_str, f_inv_sub, max_sub_w), font=f_inv_sub, fill=dim)
                if prof_str:
                    draw_text_right(draw, W - pad, sub_y, prof_str, f_inv_sub, prof_col)

                ry += row_h_px

            if len(inv_items) > len(visible_inv):
                more = len(inv_items) - len(visible_inv)
                draw_text_center(draw, W / 2, ry + int(3 * s), f"+{more} ativos", f_inv_sub, dim)

    out_w = int(round(w_pt * scale))
    out_h = int(round(h_pt * scale))
    return img.resize((out_w, out_h), Image.Resampling.LANCZOS)


def to_bgra_premul(img):
    rgba = img.convert("RGBA")
    raw = rgba.tobytes()
    out = bytearray(len(raw))
    for i in range(0, len(raw), 4):
        r, g, b, a = raw[i], raw[i + 1], raw[i + 2], raw[i + 3]
        if a == 255:
            out[i], out[i + 1], out[i + 2], out[i + 3] = b, g, r, 255
        elif a == 0:
            continue
        else:
            out[i] = (b * a + 127) // 255
            out[i + 1] = (g * a + 127) // 255
            out[i + 2] = (r * a + 127) // 255
            out[i + 3] = a
    return bytes(out)


def write_to_mmap(tag, img):
    w, h = img.size
    if w * h > MAX_PIXELS:
        return 0, 0
    buf = to_bgra_premul(img)
    if tag not in memory_maps:
        memory_maps[tag] = mmap.mmap(-1, MMAP_SIZE, tagname=tag)
    mm = memory_maps[tag]
    mm[: len(buf)] = buf
    return w, h


def handle_draw(rest):
    parts = rest.split(" ", 8)
    if len(parts) < 8:
        return
    key, view, h_str, scale_str, light_str, _room, mem_tag, colours = parts[:8]
    scale = float(scale_str or "1")
    light = light_str == "1"
    h_px = int(h_str or "0")

    with state_lock:
        summary = state["summary"]
        investments = state["investments"]
        show_values = state["show_values"]
        settings = dict(state["settings"])
        look = state["look"]
        error = state["error"]

    if view == "0":
        img = render_taskbar_icon(h_px, scale, light, has_alert(summary), mono=False)
        w, h = write_to_mmap(mem_tag, img)
        emit({"drawn": key, "w": w, "h": h, "next": 0, "look": look, "areas": [[0, 0, w, h]], "backed": False})
    elif view in ("1", "2"):
        img = render_card(scale, light, colours, summary, investments, show_values, error, settings=settings)
        w, h = write_to_mmap(mem_tag, img)
        emit({"drawn": key, "w": w, "h": h, "next": 0, "look": look, "areas": [], "backed": True})
    elif view in ("3", "4"):
        img = render_taskbar_icon(h_px, scale, light, False, mono=True)
        w, h = write_to_mmap(mem_tag, img)
        emit({"drawn": key, "w": w, "h": h, "next": 0, "look": look, "areas": [], "backed": False})
    else:
        emit({"drawn": key})


def run_preview(out_dir):
    os.makedirs(out_dir, exist_ok=True)
    cfg = load_config()
    if cfg:
        base = cfg["worker_url"].rstrip("/")
        token = cfg["widget_token"]
        summary = fetch_json(f"{base}/summary", token)
        investments = fetch_json(f"{base}/investments", token)
    else:
        load_cache()
        summary = state["summary"]
        investments = state["investments"]

    icon = render_taskbar_icon(40, 1.0, False, has_alert(summary), mono=False)
    icon.save(os.path.join(out_dir, "batteryhub_icon.png"))
    card_dark = render_card(1.5, False, "", summary, investments, True, None)
    card_dark.save(os.path.join(out_dir, "batteryhub_card_dark.png"))
    card_light = render_card(1.5, True, "", summary, investments, True, None)
    card_light.save(os.path.join(out_dir, "batteryhub_card_light.png"))
    print("Preview saved to", out_dir)


def main():
    if len(sys.argv) == 3 and sys.argv[1] == "--preview":
        run_preview(sys.argv[2])
        return

    with state_lock:
        state["settings"] = load_settings()
        if not os.path.exists(LOCAL_SETTINGS_PATH):
            save_settings(state["settings"])

    # Emit reading for BatteryHub card widget so views 2 (hover card) and 3/4 (icon) are requested
    emit({"readings": [{"widget": "wallet", "text": "", "label": "", "click": "open"}]})
    emit({"menu": [{"command": "open", "name": "Abrir Pluggy Insights...", "glyph": "E8A7", "on": False}]})
    threading.Thread(target=poll_loop, daemon=True).start()

    for line in sys.stdin:
        word, _, rest = line.rstrip("\n").partition(" ")
        if word == "draw":
            try:
                handle_draw(rest)
            except Exception as exc:
                print(f"draw error: {exc}", file=sys.stderr, flush=True)
                key = rest.split(" ", 1)[0] if rest else "wallet"
                emit({"drawn": key})
        elif word == "set":
            key, _, val = rest.partition(" ")
            key = key.strip()
            val = val.strip()
            if key:
                with state_lock:
                    if val == "":
                        state["settings"].pop(key, None)
                    else:
                        state["settings"][key] = val
                    save_settings(state["settings"])
                    state["look"] += 1
                emit({"redraw": True})
        elif word in ("open", "press", "click"):
            cfg = load_config() or {}
            open_url = cfg.get("open_url") or DEFAULT_OPEN_URL
            try:
                webbrowser.open(open_url)
            except Exception as exc:
                log(f"Falha ao abrir link: {exc}")
        elif word == "values":
            with state_lock:
                state["show_values"] = rest.strip() != "0"
                state["look"] += 1
            emit({"redraw": True})
        elif word == "lang":
            pass
    os._exit(0)


if __name__ == "__main__":
    main()
