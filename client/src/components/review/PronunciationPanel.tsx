import type { PronunciationReport } from "@toefl-prep/shared";
import { Disclosure } from "../../ui/Disclosure";
import { Kicker } from "../../ui/Heading";
import { cx } from "../../ui/cx";

// What a pronunciation engine measured from the recording: the overall figures, then every word in
// the order it was said, marked by how closely its sounds matched. A word's state is said in words
// (its title and the list under the disclosure), never by colour alone.

type Word = PronunciationReport["words"][number];

const ENGINE: Record<PronunciationReport["engine"], string> = {
  local: "measured on this machine",
  azure: "measured by Azure Speech",
};

function wordState(word: Word): "omitted" | "inserted" | "weak" | "unclear" | "clear" {
  if (word.errorType === "omission") return "omitted";
  if (word.errorType === "insertion") return "inserted";
  if (word.errorType === "mispronunciation" || (word.accuracy !== null && word.accuracy < 60)) return "weak";
  if (word.accuracy !== null && word.accuracy < 80) return "unclear";
  return "clear";
}

const STATE_CLASS: Record<ReturnType<typeof wordState>, string> = {
  omitted: "text-faint line-through decoration-correction",
  inserted: "rounded-control bg-caution-wash px-1 text-ink italic",
  weak: "rounded-control bg-correction-wash px-1 text-correction underline decoration-correction-rule",
  unclear: "rounded-control bg-caution-wash px-1 text-ink",
  clear: "text-ink",
};

const STATE_WORDS: Record<ReturnType<typeof wordState>, string> = {
  omitted: "not said",
  inserted: "added",
  weak: "mispronounced",
  unclear: "not fully clear",
  clear: "clear",
};

function Figure({ label, value }: { label: string; value: number | null }) {
  if (value === null) return null;
  return (
    <div className="min-w-0">
      <dt className="text-meta text-graphite">{label}</dt>
      <dd className="figures text-body font-semibold text-ink">
        {Math.round(value)}
        <span className="text-meta font-normal text-graphite"> / 100</span>
      </dd>
    </div>
  );
}

export default function PronunciationPanel({ report }: { report: PronunciationReport }) {
  const flagged = report.words.filter((word) => wordState(word) !== "clear");
  return (
    <div className="space-y-3 rounded-sheet border border-rule p-4">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <Kicker as="p">Pronunciation</Kicker>
        <p className="text-meta text-graphite">{ENGINE[report.engine]} · not an official score</p>
      </div>
      <dl className="grid grid-cols-2 gap-x-6 gap-y-2 sm:grid-cols-4">
        <Figure label="Accuracy" value={report.accuracy} />
        <Figure label="Fluency" value={report.fluency} />
        <Figure label="Prosody" value={report.prosody} />
        <Figure label="Completeness" value={report.completeness} />
      </dl>
      {report.words.length > 0 && (
        <p className="max-w-measure text-body leading-relaxed">
          {report.words.map((word, index) => {
            const state = wordState(word);
            const score = word.accuracy === null ? "" : `, ${Math.round(word.accuracy)} of 100`;
            return (
              <span key={`${index}-${word.word}`}>
                <span className={cx(STATE_CLASS[state])} title={`${STATE_WORDS[state]}${score}`}>
                  {word.word}
                </span>{" "}
              </span>
            );
          })}
        </p>
      )}
      {flagged.length > 0 ? (
        <Disclosure summary={`${flagged.length} ${flagged.length === 1 ? "word" : "words"} to work on`}>
          <ul className="space-y-1 text-ui text-ink-soft">
            {flagged.map((word, index) => {
              const weak = (word.phonemes ?? []).filter((p) => p.accuracy < 60).map((p) => `/${p.phoneme}/`);
              return (
                <li key={`${index}-${word.word}`}>
                  <span className="font-medium text-ink">{word.word}</span>: {STATE_WORDS[wordState(word)]}
                  {word.accuracy !== null && (
                    <>
                      {" "}
                      (<span className="figures">{Math.round(word.accuracy)}</span> of 100)
                    </>
                  )}
                  {weak.length > 0 && <> · weak sounds {weak.join(" ")}</>}
                </li>
              );
            })}
          </ul>
        </Disclosure>
      ) : (
        <p className="text-meta text-graphite">No word was flagged.</p>
      )}
    </div>
  );
}
