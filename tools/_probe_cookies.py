import sys, os, sqlite3, shutil, tempfile

for _s in (sys.stdout, sys.stderr):
    try:
        _s.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

bases = [
    os.path.expandvars(r"%LOCALAPPDATA%\Google\Chrome\User Data"),
    os.path.expandvars(r"%LOCALAPPDATA%\Microsoft\Edge\User Data"),
]
found = 0
for base in bases:
    if not os.path.isdir(base):
        continue
    for prof in os.listdir(base):
        p = os.path.join(base, prof, "Network", "Cookies")
        if not os.path.isfile(p):
            continue
        t = os.path.join(tempfile.gettempdir(), "ck_probe_%d.db" % found)
        try:
            shutil.copy2(p, t)
        except Exception as e:
            print("copy fail", p, e)
            continue
        try:
            con = sqlite3.connect(t)
            rows = con.execute(
                "select host_key,name,length(encrypted_value),"
                "datetime(expires_utc/1000000-11644473600,'unixepoch') "
                "from cookies where host_key like '%teleai%'"
            ).fetchall()
            con.close()
        except Exception as e:
            print("read fail", p, e)
            continue
        finally:
            try:
                os.remove(t)
            except Exception:
                pass
        if rows:
            found += 1
            print("==", base, prof)
            for r in rows:
                print("   ", r)
print("profiles with teleai cookies:", found)
