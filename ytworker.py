#!/usr/bin/env python3
# yt-dlp "חם": תהליך פייתון אחד שטוען את yt-dlp פעם אחת בעלייה.
#
# למה: ב-Render יש 0.1 מעבד. הפעלה רגילה של yt-dlp טוענת ומהדרת מחדש מאות
# מודולים של פייתון בכל הורדה, וזה לבד עולה עשרות שניות של המתנה למתקשר.
# כאן הטעינה קורית פעם אחת; כל הורדה רצה בתהליך-בן (fork) שמקבל את כל מה
# שכבר נטען בחינם, ואפשר להרוג אותו בבת אחת (כולל Deno) אם מבטלים הורדה.
#
# פרוטוקול (שורת JSON אחת לכל הודעה):
#   קלט  (stdin):  {"id": "j1", "url": "...", "opts": {...}, "simulate": false}
#   פלט (stdout):  {"type": "ready", ...}            הטעינה הסתיימה
#                  {"type": "pid", "id", "pid"}       התהליך-הבן של העבודה
#                  {"type": "pct", "id", "pct"}       התקדמות ההורדה
#                  {"type": "done", "id", "code", "out", "err"}
#                  {"type": "exit", "id", "code"}     התהליך-הבן הסתיים
# בלי fork (ווינדוס, בדיקות מקומיות) העבודה רצה באותו תהליך.

import gc
import json
import os
import select
import signal
import sys
import time

T0 = time.time()


def emit(obj):
    # כתיבה אחת קטנה מ-4KB = אטומית בצינור, גם כשכמה תהליכים כותבים אליו
    data = (json.dumps(obj, ensure_ascii=False) + '\n').encode('utf-8')
    if len(data) > 3800:
        obj = dict(obj)
        for k in ('err', 'out'):
            if isinstance(obj.get(k), str):
                obj[k] = obj[k][-1200:]
        data = (json.dumps(obj, ensure_ascii=False) + '\n').encode('utf-8')
    os.write(1, data)


import yt_dlp  # noqa: E402
from yt_dlp import YoutubeDL  # noqa: E402
from yt_dlp.plugins import load_all_plugins  # noqa: E402

load_all_plugins()  # תוסף ספק ה-PO Token (bgutil) מ-/etc/yt-dlp/plugins


def _player_cache():
    """
    פתרון אתגרי ה-JS של יוטיוב (Deno) מנתח בכל שיר מחדש את כל נגן יוטיוב
    (2.5MB של JS). על 0.1 מעבד זה 10 שניות מכל הורדה (נמדד ב-Render 27.11).
    ל-yt-dlp יש מטמון מובנה לגרסה המעובדת והקטנה של הנגן, והוא כבוי אצלם רק
    בגלל גודל הקבצים בדיסק. מדליקים אותו: הנגן מנותח פעם אחת (בבדיקת העלייה),
    ומאז כל שיר מקבל את הגרסה המוכנה. נגנים ישנים (יוטיוב מחליפה מדי כמה ימים)
    נמחקים מהמטמון אחרי 3 ימים. YT_PLAYER_CACHE=0 מכבה.
    """
    if os.environ.get('YT_PLAYER_CACHE', '1') == '0':
        return 'כבוי'
    from yt_dlp.extractor.youtube.jsc._builtin import ejs
    ejs.EJSBaseJCP._ENABLE_PREPROCESSED_PLAYER_CACHE = True
    root = os.path.join(os.environ.get('XDG_CACHE_HOME') or os.path.expanduser('~/.cache'), 'yt-dlp', ejs.EJSBaseJCP._CACHE_SECTION)
    old = 0
    try:
        for f in os.listdir(root):
            p = os.path.join(root, f)
            if f.startswith('player') and time.time() - os.path.getmtime(p) > 3 * 86400:
                os.remove(p)
                old += 1
    except OSError:
        pass
    return 'פעיל' + (' (נמחקו %d ישנים)' % old if old else '')


try:
    PLAYER_CACHE = _player_cache()
except Exception as e:  # noqa: BLE001 - גרסה אחרת של yt-dlp: ממשיכים בלי המטמון
    PLAYER_CACHE = 'לא זמין: %s' % e
# חימום: טוענים עכשיו את מחלץ יוטיוב האמיתי ואת שכבת הרשת, כדי שכל
# הורדה תקבל אותם מוכנים
with YoutubeDL({'quiet': True, 'no_warnings': True}) as _y:
    _y.get_info_extractor('Youtube')
gc.collect()
if hasattr(gc, 'freeze'):
    gc.freeze()  # פחות העתקות זיכרון בתהליכי הבן

FORK = hasattr(os, 'fork')


def run_job(job):
    """מריץ עבודה אחת ומדווח עליה. לא זורק."""
    jid = job.get('id')
    msgs = []
    trace = [] if job.get('trace') else None
    t_start = time.time()

    class Log:
        def debug(self, m):
            # מצב מעקב (בדיקת העלייה): כל שלב של yt-dlp עם הזמן שעבר, כדי לראות מה איטי
            if trace is not None and not str(m).startswith('[download]  '):
                trace.append('%5.1fs %s' % (time.time() - t_start, str(m)[:110]))

        def info(self, m):
            pass

        def warning(self, m):
            msgs.append('WARNING: ' + str(m))

        def error(self, m):
            msgs.append(str(m))

    last = [0.0, -1]

    def hook(d):
        if d.get('status') != 'downloading':
            return
        tot = d.get('total_bytes') or d.get('total_bytes_estimate') or 0
        got = d.get('downloaded_bytes') or 0
        if not tot:
            return
        pct = min(99, int(got * 100 / tot))
        now = time.time()
        if pct != last[1] and now - last[0] > 0.8:
            last[0], last[1] = now, pct
            emit({'type': 'pct', 'id': jid, 'pct': pct})

    out = ''
    try:
        opts = dict(job.get('opts') or {})
        opts.update({'logger': Log(), 'progress_hooks': [hook], 'quiet': True,
                     'noprogress': True, 'no_color': True})
        if trace is not None:
            opts['verbose'] = True
        with YoutubeDL(opts) as y:
            info = y.extract_info(job['url'], download=not job.get('simulate')) or {}
            if job.get('simulate'):
                out = str(info.get('format_id') or '')
                code = 0 if out else 1
            else:
                # איזה פורמט ירד (לאבחון בלוג): מזהה, סוג, קצב, גודל
                size = info.get('filesize') or info.get('filesize_approx') or 0
                out = ' '.join(str(x) for x in (
                    info.get('format_id'), info.get('ext'), info.get('acodec'),
                    (str(int(info['abr'])) + 'k') if info.get('abr') else '',
                    (str(round(size / 1048576, 1)) + 'MB') if size else '') if x)
                code = getattr(y, '_download_retcode', 0)
        flush_trace(jid, trace)
        emit({'type': 'done', 'id': jid, 'code': int(code or 0), 'out': out,
              'err': '\n'.join(msgs)[-3000:]})
    except BaseException as e:  # noqa: BLE001 - כל כשל חוזר כטקסט, כמו בשורת הפקודה
        text = '\n'.join(msgs)
        if str(e) and str(e) not in text:
            text += '\n' + type(e).__name__ + ': ' + str(e)
        flush_trace(jid, trace)
        emit({'type': 'done', 'id': jid, 'code': 1, 'out': out, 'err': text[-3000:]})


def flush_trace(jid, trace):
    if not trace:
        return
    skip = ('[debug] Optional libraries', '[debug] Request Handlers', '[debug] Plugin directories',
            '[debug] Encodings', '[debug] params', '[debug] exe versions', '[debug] Python ')
    trace = [t for t in trace if not t.lstrip().split(' ', 1)[-1].startswith(skip)][:90]
    # בחלקים קטנים, כל אחד בכתיבה אטומית אחת
    for k in range(0, len(trace), 12):
        emit({'type': 'trace', 'id': jid, 'lines': trace[k:k + 12]})


def child(job):
    try:
        signal.signal(signal.SIGTERM, signal.SIG_DFL)
        signal.signal(signal.SIGINT, signal.SIG_DFL)
        try:
            os.setpgid(0, 0)  # קבוצה משלו: הריגה אחת עוצרת גם את Deno
        except OSError:
            pass
        run_job(job)
    finally:
        os._exit(0)


def main():
    emit({'type': 'ready', 'ms': int((time.time() - T0) * 1000),
          'version': getattr(yt_dlp.version, '__version__', '?'), 'fork': FORK,
          'player_cache': PLAYER_CACHE})
    children = {}  # pid -> id
    buf = b''
    stdin = sys.stdin.fileno()
    while True:
        while FORK and children:
            try:
                pid, st = os.waitpid(-1, os.WNOHANG)
            except ChildProcessError:
                break
            if pid == 0:
                break
            jid = children.pop(pid, None)
            code = os.waitstatus_to_exitcode(st) if hasattr(os, 'waitstatus_to_exitcode') else st
            emit({'type': 'exit', 'id': jid, 'code': code})
        if FORK:
            ready, _, _ = select.select([stdin], [], [], 0.5)
            if not ready:
                continue
            chunk = os.read(stdin, 65536)
        else:
            chunk = sys.stdin.buffer.readline()
        if not chunk:
            break  # השרת נסגר
        buf += chunk
        while b'\n' in buf:
            line, buf = buf.split(b'\n', 1)
            if not line.strip():
                continue
            try:
                job = json.loads(line)
            except ValueError:
                continue
            if not FORK:
                run_job(job)
                emit({'type': 'exit', 'id': job.get('id'), 'code': 0})
                continue
            pid = os.fork()
            if pid == 0:
                child(job)
            children[pid] = job.get('id')
            emit({'type': 'pid', 'id': job.get('id'), 'pid': pid})
    for pid in list(children):
        try:
            os.killpg(pid, signal.SIGKILL)
        except OSError:
            try:
                os.kill(pid, signal.SIGKILL)
            except OSError:
                pass


if __name__ == '__main__':
    main()
