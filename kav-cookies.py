#!/usr/bin/env python3
"""
חידוש החיבור ליוטיוב של קו השירים - אוטומטי.

איך זה עובד:
  - לקו יש פרופיל Firefox משלו (%LOCALAPPDATA%\\kav-shirim\\yt-profile), נפרד
    מהפרופיל הרגיל שמשמש את ההורדות לדרייב. כל פרויקט נוגע רק בפרופיל שלו.
  - משימה מתוזמנת (KAV-Cookie-Sync, שמריצה את הקובץ הזה עם --auto) כל יום:
    מרעננת את הפרופיל ב-Firefox נסתר, מייצאת את עוגיות היוטיוב, ומעלה אותן
    לקובץ kavcookies-pc.txt בשלוחת העבודה בימות. השרת ב-Render בודק את הקובץ
    כל רבע שעה, וגם מיד כשיוטיוב חוסמת, ועובר לעוגיות החדשות בלי לעלות מחדש.
    זו אותה שיטה שמחזיקה את ההורדות לדרייב מחוברות מאז 25.09 (רענון יומי
    בדפדפן), במקום "להתחבר פעם אחת ולא לגעת", שהחזיק פחות מיום (07.12).
  - תיאום עם ההורדות לדרייב (שרת/tools/cookie-sync/refresh_cookies.py):
    נעילה משותפת ~/.cookie-sync/firefox.lock, כך שרק אחד מהם מפעיל Firefox
    בכל רגע, ובדיקת "Firefox פתוח" לכל פרופיל בנפרד (parent.lock).

הרצה ידנית: לחיצה כפולה על "חידוש-חיבור-יוטיוב.cmd"
  - אם הפרופיל לא מחובר (פעם ראשונה, או שגוגל ניתקה): נפתח חלון Firefox
    להתחברות. מתחברים (מומלץ חשבון גוגל משני), וכשמופיע דף טקסט פשוט - סוגרים.
  - העוגיות עולות לימות לבד. אם עוד אין yemot-token.txt - הן מועתקות ללוח
    ונפתח Render, כמו פעם.

אפשרויות: --new     מוחק את הפרופיל ומתחבר מחדש
          --export  רק מייצא ומעלה, בלי חלון ובלי רענון
          --auto    ריצה של המשימה המתוזמנת (בלי חלונות; יומן ב-kav-sync.log)
          --force   עם --auto: לרוץ גם אם כבר הצליח היום

yemot-token.txt (לצד הקובץ הזה, לא נכנס ל-git): קוד הגישה לימות, אותו ערך כמו
YEMOT_TOKEN ב-Render (מספר:סיסמה).
"""

import base64
import json
import os
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import time
import webbrowser

HERE = os.path.dirname(os.path.abspath(__file__))
PROFILE = os.path.join(os.environ.get("LOCALAPPDATA", os.path.expanduser("~")), "kav-shirim", "yt-profile")
FIREFOX = [
    r"C:\Program Files\Mozilla Firefox\firefox.exe",
    r"C:\Program Files (x86)\Mozilla Firefox\firefox.exe",
]
RENDER_ENV = "https://dashboard.render.com/web/srv-dbtssirm8hqs73dfbkl0/env"
# אחרי ההתחברות יוטיוב מעבירה לדף robots.txt: דף טקסט בלי סקריפטים,
# כך שהדפדפן לא מסובב את העוגיות לפני שסוגרים אותו (ההמלצה של yt-dlp).
LOGIN_URL = ("https://accounts.google.com/ServiceLogin?service=youtube&passive=true&continue="
             "https%3A%2F%2Fwww.youtube.com%2Fsignin%3Faction_handle_signin%3Dtrue%26next%3D%252Frobots.txt")
LOGIN_NAMES = ("SID", "__Secure-1PSID", "__Secure-3PSID")

# ימות: לאן עולות העוגיות (השרת קורא מאותו מקום - COOKIE_PC ב-server.js)
YM = "https://www.call2all.co.il/ym/api/"
WORK = "8"
PC_FILE = "kavcookies-pc.txt"
TOKEN_FILE = os.path.join(HERE, "yemot-token.txt")
# curl של Windows (Schannel) סומך על התעודה של נטפרי; ה-OpenSSL של פייתון לא
CURL = os.path.join(os.environ.get("SystemRoot", r"C:\Windows"), "System32", "curl.exe")

LOG_FILE = os.path.join(HERE, "kav-sync.log")
OK_FILE = os.path.join(HERE, "kav-last-ok.txt")
OK_HOURS = 20                 # המשימה רצה כל שעה; אחרי הצלחה - עד מחר
NEED_LOGIN_FILE = os.path.join(HERE, "kav-needs-login.txt")
REFRESH_TIMEOUT = 90

# נעילה משותפת עם ההורדות לדרייב. מחוץ ל-AppData בכוונה, כדי שגם ריצה מתוך
# אפליקציית Claude וגם המשימה המתוזמנת יראו את אותו קובץ.
LOCK_FILE = os.path.join(os.path.expanduser("~"), ".cookie-sync", "firefox.lock")
LOCK_WAIT = 300
LOCK_STALE = 1800


def log(msg):
    line = time.strftime("%Y-%m-%d %H:%M:%S") + "  " + msg
    try:
        print(msg)
    except Exception:
        pass
    try:
        with open(LOG_FILE, "a", encoding="utf-8") as f:
            f.write(line + "\n")
    except Exception:
        pass


# ---------- עוגיות ----------

def read_cookies():
    src = os.path.join(PROFILE, "cookies.sqlite")
    if not os.path.exists(src):
        return []
    tmp = tempfile.mkdtemp()
    try:
        for suf in ("", "-wal", "-shm"):
            if os.path.exists(src + suf):
                shutil.copy2(src + suf, os.path.join(tmp, "c.sqlite" + suf))
        db = sqlite3.connect(os.path.join(tmp, "c.sqlite"))
        rows = db.execute(
            "SELECT host, path, isSecure, expiry, name, value, isHttpOnly FROM moz_cookies "
            "WHERE (host = 'youtube.com' OR host LIKE '%.youtube.com') AND originAttributes = ''"
        ).fetchall()
        db.close()
        return rows
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def has_login(rows):
    return any(r[4] in LOGIN_NAMES for r in rows)


def netscape(rows):
    out, names, now = ["# Netscape HTTP Cookie File"], [], time.time()
    for host, path, secure, expiry, name, value, http_only in rows:
        if expiry > 10 ** 11:
            expiry //= 1000
        if expiry and expiry < now:
            continue
        out.append("\t".join([("#HttpOnly_" if http_only else "") + host,
                              "TRUE" if host.startswith(".") else "FALSE", path,
                              "TRUE" if secure else "FALSE", str(int(expiry)), name, value]))
        names.append(name)
    return "\n".join(out) + "\n", names


# ---------- Firefox ----------

def firefox():
    return next((f for f in FIREFOX if os.path.exists(f)), None)


def profile_in_use(profile_dir):
    """True אם Firefox פתוח על הפרופיל הזה: Firefox מחזיק את parent.lock
    פתוח בבלעדיות כל עוד הפרופיל בשימוש (נבדק 10.12)."""
    lock = os.path.join(profile_dir, "parent.lock")
    if not os.path.exists(lock):
        return False
    try:
        with open(lock, "a"):
            return False
    except OSError:
        return True


def lock_acquire():
    """נעילה משותפת עם ההורדות לדרייב: רק סקריפט אחד מפעיל Firefox בכל רגע."""
    os.makedirs(os.path.dirname(LOCK_FILE), exist_ok=True)
    t0 = time.time()
    while True:
        try:
            fd = os.open(LOCK_FILE, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
            os.write(fd, ("kav-shirim %d %s" % (os.getpid(), time.strftime("%Y-%m-%d %H:%M:%S"))).encode())
            os.close(fd)
            return True
        except FileExistsError:
            try:
                if time.time() - os.path.getmtime(LOCK_FILE) > LOCK_STALE:
                    os.remove(LOCK_FILE)
                    continue
            except OSError:
                pass
            if time.time() - t0 > LOCK_WAIT:
                return False
            time.sleep(5)


def lock_release():
    try:
        os.remove(LOCK_FILE)
    except OSError:
        pass


def login():
    ff = firefox()
    if not ff:
        sys.exit("לא מצאתי את Firefox. צריך להתקין Firefox ואז להריץ שוב.")
    os.makedirs(PROFILE, exist_ok=True)
    print()
    print("נפתח חלון Firefox נפרד (לא הרגיל שלך).")
    print("  1. התחבר לחשבון גוגל (עדיף חשבון משני, לא הראשי).")
    print("  2. כשמופיע דף לבן עם טקסט באנגלית - סגור את החלון.")
    print("ממתין שתסגור את החלון...")
    # -wait-for-browser: בווינדוס firefox.exe מפעיל את הדפדפן ויוצא מיד, ובלי הדגל
    # הסקריפט היה ממשיך בזמן שהחלון עוד פתוח ומדווח שאין התחברות
    subprocess.run([ff, "-no-remote", "-new-instance", "-wait-for-browser", "-profile", PROFILE, LOGIN_URL])
    time.sleep(2)


def refresh():
    """טוען את youtube.com ב-Firefox נסתר על הפרופיל של הקו, כדי שגוגל תסובב
    את העוגיות כמו בדפדפן אמיתי (כמו בהורדות לדרייב). כישלון כאן לא מפיל
    את הייצוא."""
    ff = firefox()
    if not ff:
        log("Firefox לא נמצא; מדלג על הרענון")
        return
    shot = os.path.join(tempfile.gettempdir(), "kav-refresh.png")
    cmd = [ff, "-headless", "-no-remote", "-new-instance", "-profile", PROFILE,
           "--screenshot", shot, "https://www.youtube.com/"]
    try:
        subprocess.run(cmd, timeout=REFRESH_TIMEOUT, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        log("רענון Firefox הושלם")
    except subprocess.TimeoutExpired:
        log("רענון Firefox חרג מהזמן; ממשיכים לייצוא")
    except Exception as e:
        log("רענון Firefox נכשל: " + str(e))
    finally:
        try:
            os.remove(shot)
        except Exception:
            pass


# ---------- ימות ----------

def read_yemot_token():
    try:
        with open(TOKEN_FILE, encoding="utf-8-sig") as f:
            t = f.read().strip()
    except FileNotFoundError:
        return None
    return t if ":" in t and "PASTE" not in t.upper() and "הדבק" not in t else None


def ym(method, token, **fields):
    """קריאה ל-API של ימות דרך curl. כל הערכים (גם קוד הגישה) עוברים
    מקבצים זמניים ולא בשורת הפקודה, כך שהם לא גלויים לתהליכים אחרים."""
    tmp = tempfile.mkdtemp()
    try:
        args = [CURL, "-sS", "--max-time", "60"]
        for k, v in [("token", token)] + list(fields.items()):
            p = os.path.join(tmp, k)
            with open(p, "w", encoding="utf-8", newline="") as f:
                f.write(v)
            args += ["-F", k + "=<" + p]
        args.append(YM + method)
        proc = subprocess.run(args, capture_output=True, timeout=90)
        out = proc.stdout.decode("utf-8", "replace")
        if proc.returncode:
            raise RuntimeError("curl נכשל: " + proc.stderr.decode("utf-8", "replace").strip()[:300])
        try:
            j = json.loads(out)
        except ValueError:
            raise RuntimeError("ימות החזירה תשובה לא צפויה: " + out[:200])
        if j.get("responseStatus") != "OK":
            raise RuntimeError(method + ": " + str(j.get("message") or j)[:200])
        return j
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def upload(token, text, names):
    """מעלה את העוגיות לימות ובודק שהן נשמרו כמו שהן.
    העוגיות עולות כ-base64: ימות מוחקת את התו \\ מקבצי טקסט, ו-JSON רגיל
    (עם \\n ו-\\t) היה חוזר בלי שורות ובלי טאבים (נמצא 10.12)."""
    payload = json.dumps({"t": int(time.time()), "n": len(names),
                          "b": base64.b64encode(text.encode("utf-8")).decode("ascii")})
    what = "ivr2:/" + WORK + "/" + PC_FILE
    ym("UploadTextFile", token, what=what, contents=payload)
    back = ym("GetTextFile", token, what=what).get("contents")
    try:
        same = json.loads(back) == json.loads(payload)
    except (TypeError, ValueError):
        same = False
    if not same:
        raise RuntimeError("הקובץ עלה לימות אבל לא חזר זהה בבדיקה")


# ---------- מצב ----------

def recent_ok():
    try:
        return time.time() - os.path.getmtime(OK_FILE) < OK_HOURS * 3600
    except OSError:
        return False


def mark_ok():
    try:
        os.remove(NEED_LOGIN_FILE)
    except OSError:
        pass
    try:
        with open(OK_FILE, "w", encoding="utf-8") as f:
            f.write(time.strftime("%Y-%m-%d %H:%M:%S") + "\n")
    except Exception:
        pass


def needs_login():
    """גוגל ניתקה את החשבון: רק התחברות ידנית תעזור. מודיעים בחלון פעם ביום,
    כי המשימה רצה ברקע ואחרת אף אחד לא היה יודע."""
    try:
        if time.time() - os.path.getmtime(NEED_LOGIN_FILE) < OK_HOURS * 3600:
            return
    except OSError:
        pass
    try:
        with open(NEED_LOGIN_FILE, "w", encoding="utf-8") as f:
            f.write(time.strftime("%Y-%m-%d %H:%M:%S") + "\n")
    except Exception:
        pass
    try:
        import ctypes
        ctypes.windll.user32.MessageBoxW(
            None,
            "קו השירים: החיבור ליוטיוב נותק.\n\n"
            "כדי לחדש: בתיקייה 'קו AI' לחיצה כפולה על 'חידוש-חיבור-יוטיוב',\n"
            "להתחבר בחלון שנפתח, ולסגור אותו כשמופיע דף טקסט באנגלית.\n"
            "משם הכול עולה לבד.",
            "קו השירים - צריך להתחבר מחדש", 0x30 | 0x40000)
    except Exception:
        pass


# ---------- ראשי ----------

def main():
    auto = "--auto" in sys.argv
    if auto and "--force" not in sys.argv and recent_ok():
        return

    if "--new" in sys.argv and not auto and os.path.isdir(PROFILE):
        shutil.rmtree(PROFILE, ignore_errors=True)
        print("הפרופיל הישן נמחק.")

    token = read_yemot_token()
    if auto and not token:
        raise SystemExit("חסר קוד גישה לימות ב-yemot-token.txt - אין לאן להעלות")

    rows = read_cookies()

    if auto:
        if not has_login(rows):
            needs_login()
            raise SystemExit("הפרופיל של הקו לא מחובר - צריך להתחבר ידנית פעם אחת")
        if profile_in_use(PROFILE):
            raise SystemExit("חלון ההתחברות של הקו פתוח - ננסה שוב בשעה הבאה")
        if not lock_acquire():
            raise SystemExit("ההורדות לדרייב משתמשות עכשיו ב-Firefox - ננסה שוב בשעה הבאה")
        try:
            log("מרענן את הפרופיל של הקו")
            refresh()
        finally:
            lock_release()
        rows = read_cookies()
        if not has_login(rows):
            needs_login()
            raise SystemExit("אחרי הרענון אין התחברות - גוגל ניתקה את החשבון")
    elif not has_login(rows):
        if "--export" in sys.argv:
            sys.exit("אין חיבור בפרופיל. הרץ בלי --export כדי להתחבר.")
        if profile_in_use(PROFILE):
            sys.exit("חלון ההתחברות של הקו כבר פתוח. התחבר בו וסגור אותו.")
        if not lock_acquire():
            sys.exit("ההורדות לדרייב מרעננות עכשיו את העוגיות שלהן. נסה שוב בעוד כמה דקות.")
        try:
            login()
        finally:
            lock_release()
        rows = read_cookies()
        if not has_login(rows):
            sys.exit("לא נמצאה התחברות. כנראה החלון נסגר לפני שההתחברות הסתיימה - נסה שוב.")
    else:
        print("נמצא חיבור קיים בפרופיל הייעודי (לא פותח חלון).")

    text, names = netscape(rows)

    if token:
        upload(token, text, names)
        mark_ok()
        log("העוגיות עלו לימות (%d עוגיות, כולל התחברות). השרת יעבור אליהן תוך רבע שעה, "
            "או מיד כשיוטיוב תחסום." % len(names))
        return

    # אין עדיין קוד גישה לימות: הדרך הישנה, דרך הלוח ו-Render
    subprocess.run(["clip"], input=base64.b64encode(text.encode()), check=True)
    print()
    print("הועתק ללוח:", len(names), "עוגיות, כולל התחברות. (הערכים לא מוצגים)")
    print("כדי שזה יקרה לבד מעכשיו: צור את הקובץ yemot-token.txt עם קוד הגישה לימות.")
    print()
    print("עכשיו נפתח Render. שם: Edit -> בשורה COOKIES_B64 מוחקים את הישן -> Ctrl+V -> Save")
    webbrowser.open(RENDER_ENV)


if __name__ == "__main__":
    # pythonw רץ בלי console: כל כשל נרשם ל-kav-sync.log (כמו ב-refresh_cookies.py)
    try:
        main()
    except SystemExit as e:
        if e.code not in (0, None):
            log("נעצר: " + (e.code if isinstance(e.code, str) else str(e.code)))
        raise
    except Exception as e:
        log("שגיאה: " + str(e))
        raise
