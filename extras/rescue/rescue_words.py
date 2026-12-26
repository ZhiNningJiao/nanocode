"""Understands what the owner types in chat. Pure functions: no network, no files except the word lists (words/*.json).

parse(sentence) → {"kind": …, "seat": …} or None (not meant for us):
  takeover(seat) / switch / revive / restart-bridge / restart-ask / restart-yes / cancel / status / address / help
  near    looks like a rescue word but is not one: answer with the list of words
  fuzzy   "what's going on?": ordinary chat while the agent is alive; answered by us only when it is not

The sentence is normalised first (width, spaces, punctuation, case) and must then be exactly "politeness + one command + politeness". One unknown
character and it does not count, so "don't restart the bridge yet" never triggers anything. The filler list must therefore never contain a word
that changes the meaning: no "not", no "don't", no question words.

Config: "words" = which lists, in order: a name from words/ or the path of your own file (relative to the config file). "seat_patterns" = your own short forms for seats,
[{"re": "a([1-6])", "seat": "A{1}"}]; without it the registered names are what can be said.
"""
import json
import os
import re
import unicodedata

import rescue_conf

HERE = os.path.dirname(os.path.abspath(__file__))
CFG = rescue_conf.load()


def normalize(text):
    t = unicodedata.normalize("NFKC", text or "").lower()
    return "".join(c for c in t if unicodedata.category(c)[0] in "LN")


def _seat_forms(cfg):
    """[(regex without groups that matter to us, seat name or template)]"""
    if cfg["seat_patterns"]:
        return [(p["re"], p["seat"]) for p in cfg["seat_patterns"]]
    names = sorted(rescue_conf.seats(cfg, tabs=False), key=len, reverse=True)
    return [(re.escape(normalize(n)), n) for n in names]


class Words:
    def __init__(self, path, cfg):
        with open(path, encoding="utf-8") as f:
            d = json.load(f)
        self.forms = _seat_forms(cfg)
        seat = "(?P<seat>%s)(?:%s)?" % ("|".join(re.sub(r"\((?!\?)", "(?:", r) for r, _ in self.forms) or "(?!)", d.get("seat_suffix") or "(?!)")
        service = "|".join([*map(re.escape, map(normalize, cfg["service_words"])), d.get("service") or "(?!)"])
        filler = "(?:%s)*" % (d.get("filler") or "(?!)")
        self.max_len = d.get("max_len", 24)
        self.help = d.get("help", [])

        def full(p, wrap=False):
            p = p.replace("{seat}", seat).replace("{service}", service).replace("{filler*}", filler)
            return re.compile("^%s(?:%s)%s$" % (filler + "?", p, filler) if wrap else "^(?:%s)$" % p)
        self.commands = [(k, full(p, True)) for k, p in d.get("commands", [])]
        self.hints = [(k, full(p)) for k in ("near", "fuzzy") for p in d.get(k, [])]

    def seat_name(self, said):
        for r, name in self.forms:
            m = re.fullmatch(r, said)
            if m:
                return re.sub(r"\{(\d)\}", lambda g: (m.group(int(g.group(1))) or "").upper(), name)
        return ""

    def parse(self, n):
        if len(n) > self.max_len:      # rescue words are short; anything long is chat
            return None
        for table in (self.commands, self.hints):
            for kind, pat in table:
                m = pat.match(n)
                if m:
                    return {"kind": kind, "seat": self.seat_name(m.group("seat")) if kind == "takeover" else ""}
        return None


LISTS = [Words(os.path.join(HERE, "words", w + ".json") if re.fullmatch(r"[a-z]{2}", w) else os.path.join(os.path.dirname(CFG["config_file"]), os.path.expanduser(w)), CFG) for w in CFG["words"]]


def parse(text):
    n = normalize(text)
    got = [r for r in (w.parse(n) for w in LISTS) if r] if n else []
    return next((r for r in got if r["kind"] not in ("near", "fuzzy")), got[0] if got else None)


def help_text():
    fill = {"{example}": rescue_conf.example_seat(CFG, rescue_conf.seats(CFG, tabs=False)), "{restart}": CFG["restart_say"],
            "{seat_help}": CFG["seat_help"] or ", ".join(rescue_conf.seats(CFG, tabs=False))}
    out = []
    for w in LISTS:
        lines = [ln.replace("{bridge}", "") for ln in w.help if CFG["bridge_unit"] or not ln.startswith("{bridge}")]
        for k, v in fill.items():
            lines = [ln.replace(k, v) for ln in lines]
        out += ["\n".join(lines)] if lines else []
    return "\n\n".join(out) + ("\n" + CFG["help_extra"] if CFG["help_extra"] else "")


HELP = help_text()
