#!/usr/bin/env bash
# Makes about 5 second test clips on a Mac with its built-in voices. Invented names and addresses only. No recording of a person.
# A clean computer voice is easier than a phone on a job site, so a pass here still needs a real call.
set -euo pipefail
cd "$(dirname "$0")"
mkdir -p samples
clip() { # name, voice, words that must be heard, sentence
  say -v "$2" -o "samples/$1.aiff" "$4"
  afconvert -f WAVE -d LEI16@16000 -c 1 "samples/$1.aiff" "samples/$1.raw.wav"
  python3 - "samples/$1.raw.wav" "samples/$1.wav" <<'PY'
import sys, wave
source, target = sys.argv[1:]
with wave.open(source, "rb") as file:
    audio = file.readframes(file.getnframes())
audio = audio[:32000 * 6].ljust(32000 * 5, b"\0")  # 5 to 6 seconds, and the plain 44 byte header the service expects
with wave.open(target, "wb") as file:
    file.setnchannels(1); file.setsampwidth(2); file.setframerate(16000); file.writeframes(audio)
PY
  rm -f "samples/$1.aiff" "samples/$1.raw.wav"
  printf '%s' "$3" > "samples/$1.txt"
}
clip address Samantha 'Peachtree|Marietta|crew' 'Send the crew to fourteen twenty Peachtree Street in Marietta tomorrow morning.'
clip name Samantha 'Hernandez|draft|email' 'Draft an email to Maria Hernandez about the demolition schedule for Friday.'
clip job Fred 'Harbor Plaza|bid|Thursday' 'What is the bid due date for Harbor Plaza? I think it was moved to Thursday.'
clip texts Samantha 'texts|Robert Coleman|call' 'Check my texts and tell me if Robert Coleman asked me to call him back today.'
clip street Fred 'Roswell|dumpster|Monday' 'We need a dumpster at eighty five Roswell Road before seven on Monday morning.'
ls samples/*.wav
