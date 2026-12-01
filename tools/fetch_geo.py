#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
FeMap 7.2.16 — tools/fetch_geo.py
Скачивает список геостационарных спутников с CelesTrak и пишет
frontend/data/geo-sats.json — файл данных для слоя «Геостационарные спутники».

Запуск (Termux или Pydroid 3), раз в месяц или когда нужно обновить:
    python tools/fetch_geo.py ~/storage/shared/FEM
Без аргумента ищет папку frontend/data рядом (в корне проекта или на уровень выше).

Только стандартная библиотека Python (pip не нужен).

Что делает:
  1. Скачивает орбитальные элементы группы GEO (CelesTrak GP, JSON).
  2. Пробует скачать каталог SATCAT (статус «действует/не действует», страна-владелец).
     Если не вышло — статус определяется по орбите (наклон, дрейф).
  3. Раскладывает спутники по группам по правилам из frontend/data/geo-groups.json
     (файл создаётся при первом запуске; его можно править руками — порядок правил важен,
     первое совпавшее выигрывает, поле "re" — регулярное выражение по названию).
  4. Пишет frontend/data/geo-sats.json и печатает статистику по группам и статусам.

Отладка без сети:  python tools/fetch_geo.py <папка> --input gp.json [--satcat satcat.json]
"""
import argparse
import json
import os
import re
import sys
import time
import urllib.request

GP_URL = "https://celestrak.org/NORAD/elements/gp.php?GROUP=geo&FORMAT=json"
SATCAT_URL = "https://celestrak.org/satcat/records.php?GROUP=geo&FORMAT=json"
HEADERS = {
    "User-Agent": "Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Mobile Safari/537.36",
    "Accept": "application/json,*/*;q=0.8",
}
SIDEREAL_MM = 1.00273791          # оборотов в сутки у идеальной геостационарной орбиты

# Группы по умолчанию: порядок важен, первое совпадение выигрывает.
DEFAULT_RULES = [
    {"id": "weather", "ru": "Метеорологические", "en": "Weather",
     "de": "Wetter", "re": r"METEOSAT|^MSG[- ]|^MTG[- ]|GOES|HIMAWARI|MTSAT|ELEKTRO|FENGYUN|^FY-|GK-2|COMS|INSAT-3D|METOP-SG|ELECTRO-L"},
    {"id": "nav", "ru": "Навигация и дополнения", "en": "Navigation & augmentation",
     "de": "Navigation", "re": r"BEIDOU|BDS-|QZS|IRNSS|NAVIC|EGNOS|WAAS|GAGAN|MSAS|GALILEO"},
    {"id": "mil", "ru": "Военные и правительственные", "en": "Military & government",
     "de": "Militär & Regierung", "re": r"^USA[ -]\d|WGS|MUOS|SBIRS|AEHF|MILSTAR|DSCS|SKYNET|SYRACUSE|SICRAL|ATHENA|GSSAP|NROL|MERCURY|MENTOR|ORION|^DSP|TACSAT|ADVANCED EXTREMELY|FLTSATCOM|^UFO|LEASAT|SATCOM BW|XTAR|COMSATBW|^LUCH-5|LUCH \(OLYMP|OLYMP-K|^GSAT-7|SPAINSAT|ISRAEL|OFEQ"},
    {"id": "relay", "ru": "Ретрансляторы (TDRS, EDRS)", "en": "Data relay (TDRS, EDRS)",
     "de": "Datenrelais", "re": r"TDRS|EDRS|SDO|SDRS|DATA RELAY|LUCH-5"},
    {"id": "ses", "ru": "SES / Astra", "en": "SES / Astra", "de": "SES / Astra",
     "re": r"^ASTRA|^SES-|^SES |^NSS|^AMC-|^NEW SKIES|^O3B|^SIRIUS"},
    {"id": "eutelsat", "ru": "Eutelsat / Hot Bird", "en": "Eutelsat / Hot Bird", "de": "Eutelsat / Hot Bird",
     "re": r"EUTELSAT|HOT BIRD|HOTBIRD|^KA-SAT|^EUROBIRD|ATLANTIC BIRD|^W\d[A-Z]? |^WEST"},
    {"id": "intelsat", "ru": "Intelsat", "en": "Intelsat", "de": "Intelsat",
     "re": r"INTELSAT|^IS-\d|^GALAXY|^HORIZONS|^PAS-|^TELSTAR"},
    {"id": "telesat", "ru": "Telesat (Anik, Nimiq)", "en": "Telesat (Anik, Nimiq)", "de": "Telesat",
     "re": r"^ANIK|^NIMIQ|^TELESAT"},
    {"id": "ru", "ru": "Россия (Ямал, Экспресс и др.)", "en": "Russia (Yamal, Express etc.)", "de": "Russland",
     "re": r"^YAMAL|^EXPRESS|^LUCH|^GORIZONT|^EKRAN|^RADUGA|^BLAGOVESHCHENIE|^KOSMOS|^ARKTIKA|^BONUM|^ARKTIKA"},
    {"id": "us", "ru": "США (DirecTV, Dish, Sirius, Viasat)", "en": "USA (DirecTV, Dish, Sirius, Viasat)", "de": "USA",
     "re": r"DIRECTV|^DBS-|^ECHOSTAR|^DISH|^EUTELSAT 117|^XM-|^SIRIUSXM|^SPACEWAY|^VIASAT|^JUPITER|^WILDBLUE|^AMERICOM|^TERRESTAR|^SKYTERRA|^HUGHES|^SATMEX|^ECHO|^AMAZONAS|^NIMIQ"},
    {"id": "hispasat", "ru": "Hispasat / Amazonas", "en": "Hispasat / Amazonas", "de": "Hispasat",
     "re": r"HISPASAT|^AMAZONAS|^SPAINSAT"},
    {"id": "nordic", "ru": "Thor / Hellas / Nordic", "en": "Thor / Hellas / Nordic", "de": "Thor / Hellas",
     "re": r"^THOR|^HELLAS|^NILESAT|^EUROPE\*STAR"},
    {"id": "mideast", "ru": "Ближний Восток и Турция", "en": "Middle East & Turkey", "de": "Naher Osten",
     "re": r"ARABSAT|^BADR|YAHSAT|AL YAH|^ES'HAIL|^ESHAIL|^TURKSAT|^TÜRKSAT|^AMOS|^SPACECOM|^NILESAT|^AZERSPACE|^KAZSAT|^PAKSAT|^ISRAEL"},
    {"id": "china", "ru": "Китай", "en": "China", "de": "China",
     "re": r"CHINASAT|^ZX-|ZHONGXING|SINOSAT|^APSTAR|^TIANLIAN|^TJS|^SHIJIAN|^TIANTONG|^CHINASAT|^ASIASAT"},
    {"id": "india", "ru": "Индия (Insat, GSAT)", "en": "India (Insat, GSAT)", "de": "Indien",
     "re": r"^INSAT|^GSAT|^EDUSAT|^HYLAS"},
    {"id": "jpkr", "ru": "Япония и Корея", "en": "Japan & Korea", "de": "Japan & Korea",
     "re": r"^JCSAT|^SUPERBIRD|^N-STAR|^BSAT|^KOREASAT|^MUGUNGHWA|^SKY PERFECT|^QZS|^LEOS|^SJ-"},
    {"id": "sea", "ru": "Юго-Восточная Азия", "en": "South-East Asia", "de": "Südostasien",
     "re": r"THAICOM|^MEASAT|^PALAPA|^TELKOM|^ABS-|^VINASAT|^NUSANTARA|^LAOSAT|^BRISAT"},
    {"id": "mobile", "ru": "Мобильная связь (Inmarsat, Thuraya)", "en": "Mobile (Inmarsat, Thuraya)", "de": "Mobilfunk",
     "re": r"INMARSAT|THURAYA|^OMNISPACE|^ICO |^AMSC|^MSAT|^SKYTERRA|^TERRESTAR"},
    {"id": "other", "ru": "Прочие", "en": "Other", "de": "Sonstige", "re": r".*"},
]


def fetch(url, timeout=120):
    req = urllib.request.Request(url, headers=HEADERS)
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.read().decode("utf-8", "replace")


def find_data_dir(base):
    base = os.path.expanduser(base) if base else os.getcwd()
    for c in (os.path.join(base, "frontend", "data"),
              os.path.join(base, "FEM", "frontend", "data"),
              os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "frontend", "data")):
        if os.path.isdir(c):
            return os.path.abspath(c)
    return None


def load_rules(data_dir):
    path = os.path.join(data_dir, "geo-groups.json")
    if os.path.exists(path):
        with open(path, encoding="utf-8") as f:
            rules = json.load(f)
        print("Правила групп:", path, "(%d)" % len(rules))
    else:
        rules = DEFAULT_RULES
        with open(path, "w", encoding="utf-8") as f:
            json.dump(rules, f, ensure_ascii=False, indent=1)
        print("Правила групп по умолчанию записаны в", path)
    comp = []
    for r in rules:
        comp.append((r, re.compile(r.get("re", ".*"), re.I)))
    return rules, comp


def group_of(name, comp):
    for r, rx in comp:
        if rx.search(name):
            return r["id"]
    return "other"


def status_of(ops, inc, mm):
    """work — работает; incl — работает на наклонной орбите; dead — не управляется; ? — нет данных."""
    drift = abs(mm - SIDEREAL_MM)
    if ops in ("-", "D", "X"):
        return "dead" if ops != "X" else "incl"
    if ops in ("+", "P", "B", "S"):
        return "incl" if inc > 0.5 else "work"
    # статуса нет — решаем по орбите
    if inc > 3.0 or drift > 0.003:
        return "dead"
    if inc > 0.5:
        return "incl"
    return "work"


def r(x, n):
    return round(float(x), n)


def main():
    ap = argparse.ArgumentParser(description="CelesTrak GEO -> frontend/data/geo-sats.json")
    ap.add_argument("base", nargs="?", default=None, help="папка проекта (где frontend/)")
    ap.add_argument("--input", help="локальный gp.json вместо скачивания (отладка)")
    ap.add_argument("--satcat", help="локальный satcat.json вместо скачивания (отладка)")
    ap.add_argument("--out", help="куда писать geo-sats.json (по умолчанию frontend/data)")
    a = ap.parse_args()

    data_dir = a.out or find_data_dir(a.base)
    if not data_dir or not os.path.isdir(data_dir):
        print("Папка frontend/data не найдена. Укажи папку проекта: python tools/fetch_geo.py ~/storage/shared/FEM")
        return 1

    # 1. орбитальные элементы
    try:
        if a.input:
            gp = json.load(open(a.input, encoding="utf-8"))
        else:
            print("Скачиваю GP:", GP_URL)
            gp = json.loads(fetch(GP_URL))
    except Exception as e:  # noqa
        print("Не удалось получить GP-данные:", e)
        return 1
    if not isinstance(gp, list) or not gp:
        print("Пустой или непонятный ответ:", str(gp)[:200])
        return 1
    print("  объектов:", len(gp))

    # 2. SATCAT (необязательно)
    satcat = {}
    try:
        if a.satcat:
            sc = json.load(open(a.satcat, encoding="utf-8"))
        else:
            print("Скачиваю SATCAT:", SATCAT_URL)
            sc = json.loads(fetch(SATCAT_URL))
        for rec in sc:
            satcat[int(rec.get("NORAD_CAT_ID"))] = rec
        print("  записей SATCAT:", len(satcat))
    except Exception as e:  # noqa
        print("  SATCAT недоступен (%s) — статус определю по орбите." % e)

    rules, comp = load_rules(data_dir)

    sats = []
    stat = {}
    bad = 0
    for o in gp:
        try:
            norad = int(o["NORAD_CAT_ID"])
            name = str(o["OBJECT_NAME"]).strip()
            inc = float(o["INCLINATION"])
            mm = float(o["MEAN_MOTION"])
            sc = satcat.get(norad, {})
            ops = sc.get("OPS_STATUS_CODE") or None
            st = status_of(ops, inc, mm)
            g = group_of(name, comp)
            sats.append({
                "n": name, "id": norad, "int": o.get("OBJECT_ID", ""),
                "g": g, "st": st, "ow": sc.get("OWNER", ""), "ops": ops or "",
                "ep": o["EPOCH"][:19],
                "mm": r(mm, 8), "e": r(o["ECCENTRICITY"], 7), "i": r(inc, 4),
                "o": r(o["RA_OF_ASC_NODE"], 4), "w": r(o["ARG_OF_PERICENTER"], 4),
                "m": r(o["MEAN_ANOMALY"], 4), "bs": float(o.get("BSTAR", 0) or 0),
                "md": float(o.get("MEAN_MOTION_DOT", 0) or 0),
            })
            stat[(g, st)] = stat.get((g, st), 0) + 1
        except Exception:  # noqa
            bad += 1
    sats.sort(key=lambda s: (s["g"], s["n"]))

    out = {
        "generated": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "source": "CelesTrak GP (GROUP=geo)" + (" + SATCAT" if satcat else ""),
        "groups": [{"id": x["id"], "ru": x["ru"], "en": x.get("en", x["ru"]), "de": x.get("de", x.get("en", x["ru"]))}
                   for x in rules],
        "count": len(sats),
        "sats": sats,
    }
    path = os.path.join(data_dir, "geo-sats.json")
    with open(path, "w", encoding="utf-8") as f:
        json.dump(out, f, ensure_ascii=False, separators=(",", ":"))
    size = os.path.getsize(path)

    print("OK ->", path, size, "байт, спутников:", len(sats), ("(пропущено битых: %d)" % bad) if bad else "")
    print("\nСТАТИСТИКА по группам (работает / наклонная орбита / неуправляемые):")
    gids = [x["id"] for x in rules]
    for gid in gids:
        w = stat.get((gid, "work"), 0)
        i = stat.get((gid, "incl"), 0)
        d = stat.get((gid, "dead"), 0)
        if w + i + d:
            print("  %-9s %4d / %4d / %4d" % (gid, w, i, d))
    other = [s["n"] for s in sats if s["g"] == "other"]
    print("\nВ «Прочих» %d; первые 25 названий (если среди них есть известные — добавь правило в geo-groups.json):" % len(other))
    print("  " + "; ".join(other[:25]))
    return 0


if __name__ == "__main__":
    sys.exit(main())
