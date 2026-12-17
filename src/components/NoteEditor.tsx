import {
  CalendarClock,
  Camera,
  MessageCircle,
  ClipboardPaste,
  Copy,
  History,
  ListPlus,
  PackageCheck,
  Plus,
  Sparkles,
  Tags,
  Target,
  Undo2,
  X,
} from "lucide-react";
import { useLiveQuery } from "dexie-react-hooks";
import { matchName, parseTitle } from "@/lib/agenda-match";
import { nextUsualSession } from "@/lib/schedule";
import { useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject } from "react";
import { askAssistant, assistantAvailable, copyForClaude, pasteFromClaude } from "@/lib/assistant";
import { useLocalAi } from "@/lib/local-ai";
import { fmtDateTime, fmtDay, localDay } from "@/lib/dates";
import { db } from "@/lib/db";
import { htmlToText, isEmptyHtml, textToHtml } from "@/lib/html";
import { fullName } from "@/lib/labels";
import { useForecasts, useGoals, useNoteVersions, usePatients } from "@/lib/queries";
import { create, update } from "@/lib/repo";
import type { Forecast, Note, NoteKind, Patient, PendingPhoto } from "@/lib/types";
import { NotePhotoPicker, attachPhotos } from "./NotePhotos";
import { RichEditor } from "./RichEditor";
import { QuickCapture } from "./SessionTools";
import { NOTE_TEMPLATE, buildNoteHtml, dropEmptyRubrics, forgottenFacts, insertInRubric, isTemplateOnly, jotsToRaw, rawToJots } from "@/lib/session-note";
import type { Editor } from "@tiptap/react";
import { ActivityPicker } from "./ActivityPicker";
import { LastSessionRecap } from "./LastSessionRecap";
import { Button, Field, Input, Modal, cx, toast } from "./ui";
import { useUnsavedGuard } from "./UnsavedGuard";

/**
 * Saisie d'une note (observation de séance ou note générale).
 * - enregistrée d'abord sur l'appareil (fonctionne hors ligne) ;
 * - brouillon de secours enregistré automatiquement toutes les 3 secondes ;
 * - bouton Enregistrer toujours visible, même avec un long texte sur téléphone ;
 * - les prévisions du patient peuvent être reprises dans la note.
 */
export function NoteEditor({
  patient,
  note,
  kind = "seance",
  onDone,
  compact,
  closeRef,
  defaultDate,
  autoFocus = true,
  reopened = false,
}: {
  /** La note du jour existait déjà et a été rouverte (au lieu d'en créer une nouvelle). */
  reopened?: boolean;
  /** Notes côte à côte : seule la première colonne prend le curseur (sinon la page saute à la dernière). */
  autoFocus?: boolean;
  patient: Patient;
  note?: Note | null;
  kind?: NoteKind;
  onDone: () => void;
  compact?: boolean;
  /** Date proposée pour une nouvelle note de séance (ex. la journée affichée). Aujourd'hui sinon. */
  defaultDate?: string;
  /** Permet au conteneur (fenêtre, onglet) de demander la fermeture en passant par le garde. */
  closeRef?: MutableRefObject<(() => void) | null>;
}) {
  const draftKey = `note:${note?.id ?? `new:${kind}:${patient.id}`}`;
  // Nouvelle note de séance : les trois rubriques sont déjà écrites, on remplit directement.
  const initialHtml = note?.content_html ?? (kind === "seance" ? NOTE_TEMPLATE : "");
  // Les observations de séance sont datées du jour par défaut ; la date reste modifiable.
  const initialDate = note?.note_date ?? (kind === "seance" ? (defaultDate ?? localDay()) : "");

  const [html, setHtml] = useState(initialHtml);
  const [day, setDay] = useState(initialDate);
  const initialJots = useMemo(() => rawToJots(note?.raw_text), [note?.raw_text]);
  const [jots, setJots] = useState<string[]>(initialJots);
  /** Texte avant la mise au propre (pour revenir en arrière, non conservé). */
  const [beforeCleanup, setBeforeCleanup] = useState<string | null>(null);
  /** Éditeur et curseur : les activités s'insèrent là où le curseur a été posé. */
  const editorRef = useRef<Editor | null>(null);
  const cursorSet = useRef(false);
  const onEditor = useCallback(
    (ed: Editor) => {
      editorRef.current = ed;
      ed.on("selectionUpdate", () => {
        if (ed.isFocused) cursorSet.current = true;
      });
      ed.on("focus", () => (cursorSet.current = true));
      // Nouvelle note : curseur juste après « Activités : ».
      if (autoFocus && !note && kind === "seance") {
        const first = ed.state.doc.firstChild;
        if (first)
          setTimeout(
            () =>
              ed
                .chain()
                .focus()
                .setTextSelection(first.nodeSize - 1)
                .run(),
            0,
          );
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );
  function insertActivity(rubric: Parameters<typeof insertInRubric>[1], text: string) {
    const ed = editorRef.current;
    if (!ed || !cursorSet.current) {
      setHtml((h) => insertInRubric(h, rubric, text));
      return;
    }
    const { from } = ed.state.selection;
    const before = ed.state.doc.textBetween(ed.state.selection.$from.start(), from, "\n").replace(/\u00a0/g, " ");
    const sep = !before.trim()
      ? / $/.test(before) || !before
        ? ""
        : " "
      : /[.;:,!?(]\s*$/.test(before)
        ? /\s$/.test(before)
          ? ""
          : " "
        : /\s$/.test(before)
          ? "; "
          : " ; ";
    ed.chain()
      .focus()
      .unsetAllMarks()
      .insertContent(sep + text)
      .run();
  }
  const goals = useGoals(kind === "seance" ? patient.id : undefined).filter((g) => g.status === "en_cours" || note?.goal_ids?.includes(g.id));
  const initialGoalIds = useMemo(() => note?.goal_ids ?? [], [note?.goal_ids]);
  const [goalIds, setGoalIds] = useState<string[]>(initialGoalIds);
  const [transfers, setTransfers] = useState<string[]>([]);
  /** Photos prises pendant la saisie : rattachées à la note à l'enregistrement. */
  const [photos, setPhotos] = useState<PendingPhoto[]>([]);
  /** « À préparer pour la prochaine séance » : prévisions créées à l'enregistrement. */
  const [prep, setPrep] = useState<PrepItem[]>([]);
  /** Outil ouvert sous la barre (mots-clés pendant la séance pour une nouvelle note). */
  // Côte à côte : outils fermés pour garder la place d'écrire.
  const [panel, setPanel] = useState<Panel>(kind === "seance" && !note && !compact ? "mots" : null);
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState<{
    html: string;
    saved_at: string;
    note_date: string | null;
    jots?: string[];
    photos?: PendingPhoto[];
  } | null>(null);
  const [showHistory, setShowHistory] = useState(false);
  const savedRef = useRef(false);
  const releaseRef = useRef<(() => void) | null>(null);

  /** Message pour les parents collé depuis Claude : enregistré avec la note, prêt dans « Envoi aux familles ». */
  const [familyMsg, setFamilyMsg] = useState("");
  const dirty =
    familyMsg.trim() !== "" ||
    html !== initialHtml ||
    day !== initialDate ||
    transfers.length > 0 ||
    photos.length > 0 ||
    prep.length > 0 ||
    jots.join("\n") !== initialJots.join("\n") ||
    goalIds.join() !== initialGoalIds.join();

  // Brouillon de secours : proposé à la réouverture s'il diffère de la note.
  useEffect(() => {
    void db.drafts.get(draftKey).then((d) => {
      if (d && ((d.html !== initialHtml && !isEmptyHtml(d.html)) || (d.jots?.length ?? 0) > initialJots.length || (d.photos?.length ?? 0) > 0)) setDraft(d);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draftKey, initialHtml]);

  useEffect(() => {
    if (!dirty) return;
    const t = setTimeout(() => {
      if (savedRef.current) return;
      void db.drafts.put({
        key: draftKey,
        html,
        note_date: day || null,
        jots,
        photos,
        saved_at: new Date().toISOString(),
      });
    }, 3000);
    return () => clearTimeout(t);
  }, [html, day, jots, photos, dirty, draftKey]);

  /** Une photo est gardée tout de suite dans le brouillon : sur téléphone, l'appareil photo peut recharger la page. */
  function addPhotos(added: PendingPhoto[]) {
    const next = [...photos, ...added];
    setPhotos(next);
    void db.drafts.put({
      key: draftKey,
      html,
      note_date: day || null,
      jots,
      photos: next,
      saved_at: new Date().toISOString(),
    });
    toast(added.length > 1 ? `${added.length} photos ajoutées` : "Photo ajoutée");
  }

  const forecasts = useForecasts(patient.id).filter((f) => f.status === "a_faire" && !transfers.includes(f.id));

  // Prochaine séance proposée pour « À préparer » : d'abord l'agenda Google, sinon le jour habituel.
  const allPatients = usePatients();
  const agendaNext = useLiveQuery(async () => {
    if (!day || kind !== "seance") return null;
    const evs = (await db.agenda_events.where("day").above(day).toArray()).sort((a, b) => (a.day + a.time).localeCompare(b.day + b.time));
    return evs.find((e) => parseTitle(e.title).names.some((n) => matchName(n, allPatients).patient?.id === patient.id))?.day ?? null;
  }, [day, kind, patient.id, allPatients]);
  const nextDate = agendaNext ?? (day ? nextUsualSession(patient, day) : null);

  const save = useCallback(
    async (leaving = false): Promise<boolean> => {
      if (!day) {
        toast("Choisis la date de la note avant d'enregistrer.", "error");
        return false;
      }
      const filled = isTemplateOnly(html) ? "" : dropEmptyRubrics(html);
      if (isEmptyHtml(filled) && jots.length === 0 && photos.length === 0) {
        toast("La note est vide.", "error");
        return false;
      }
      const raw = jotsToRaw(jots);
      // Des mots-clés sans note rédigée : ils deviennent le contenu, pour ne rien perdre.
      const content = !isEmptyHtml(filled)
        ? filled
        : jots.length
          ? buildNoteHtml({
              fait: "",
              observe: jots.join(" ; "),
              reprendre: "",
            })
          : `<p>Photo${photos.length > 1 ? "s" : ""} de la séance.</p>`;
      try {
        const saved = note
          ? (await update("notes", note.id, {
              content_html: content,
              note_date: day,
              raw_text: raw,
              goal_ids: goalIds,
            }),
            note)
          : await create("notes", {
              patient_id: patient.id,
              kind,
              note_date: day,
              content_html: content,
              raw_text: raw,
              goal_ids: goalIds,
            });
        for (const id of transfers)
          await update("forecasts", id, {
            status: "transferee",
            note_id: saved.id,
          });
        if (photos.length) await attachPhotos(photos, patient.id, saved.id, day);
        if (familyMsg.trim()) {
          const existing = (await db.family_reports.where("note_id").equals(saved.id).toArray()).find((r) => !r.deleted_at);
          if (existing)
            await update("family_reports", existing.id, {
              content: familyMsg.trim(),
              status: "brouillon",
            });
          else
            await create("family_reports", {
              patient_id: patient.id,
              note_id: saved.id,
              report_date: day,
              content: familyMsg.trim(),
              status: "brouillon",
              sent_at: null,
              sent_via: null,
              recipients: null,
              published: false,
              patient_first_name: patient.first_name,
            });
        }
        for (const it of prep)
          await create("forecasts", {
            patient_id: patient.id,
            content: `À préparer : ${it.content}`,
            planned_date: it.date,
            status: "a_faire",
            note_id: null,
          });
        savedRef.current = true;
        releaseRef.current?.();
        await db.drafts.delete(draftKey);
        toast(familyMsg.trim() ? "Note enregistrée · message prêt dans « Envoi aux familles »" : "Note enregistrée");
        if (!leaving) onDone();
        return true;
      } catch (e) {
        toast((e as Error).message, "error");
        return false;
      }
    },
    [day, html, jots, goalIds, photos, prep, note, patient, kind, transfers, draftKey, onDone, familyMsg],
  );

  const label = `${kind === "seance" ? "Note de séance" : "Note"} — ${fullName(patient)}`;
  const guard = useUnsavedGuard({ dirty, label, onSave: save });
  releaseRef.current = guard.release;
  if (closeRef) closeRef.current = () => guard.askBeforeClose(onDone);

  const sourceText = () =>
    [
      htmlToText(isTemplateOnly(html) ? "" : dropEmptyRubrics(html)),
      jots.length ? `Mots-clés de séance : ${jots.join(" ; ")}` : "",
      goalIds.length
        ? `Objectifs travaillés : ${goals
            .filter((g) => goalIds.includes(g.id))
            .map((g) => g.title)
            .join(" ; ")}`
        : "",
    ]
      .filter(Boolean)
      .join("\n\n");

  async function cleanUp() {
    const text = sourceText();
    if (!text) return;
    setBusy(true);
    try {
      const out = await askAssistant("note", text, patient);
      if (!out.trim()) throw new Error("L'assistant a renvoyé une réponse vide.");
      setBeforeCleanup(html);
      setHtml(textToHtml(out));
      const lost = forgottenFacts(text, out);
      if (lost.length) toast(`Attention, l'assistant a peut-être oublié : ${lost.join(", ")}. Vérifie, ou reviens au texte d'origine.`, "error");
      else toast("Note mise au propre. Relis-la avant d'enregistrer.");
    } catch (e) {
      toast((e as Error).message, "error");
    } finally {
      setBusy(false);
    }
  }

  function takeForecast(f: Forecast) {
    setHtml((h) => `${h}<p><strong>Prévu :</strong> ${escapeHtml(f.content)}</p>`);
    setTransfers((t) => [...t, f.id]);
  }

  useLocalAi(); // se remet à jour quand l'assistant de l'ordinateur devient disponible
  const canAssist = assistantAvailable();
  const empty = (isEmptyHtml(html) || isTemplateOnly(html)) && jots.length === 0;

  const recap = kind === "seance" ? <LastSessionRecap patientId={patient.id} day={day} currentId={note?.id} compact={compact} defaultOpen={!compact} /> : null;

  const toolBtn = (id: Panel, label: string, Icon: typeof Tags, count?: number) => (
    <button
      type="button"
      aria-expanded={panel === id}
      onClick={() => setPanel(panel === id ? null : id)}
      className={cx(
        "inline-flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-sm font-semibold",
        panel === id ? "border-pen bg-pen text-white" : "border-rule bg-sheet text-ink hover:border-pen",
      )}
    >
      <Icon className="size-4" aria-hidden /> {label}
      {count ? <span className={cx("rounded-full px-1.5 text-xs", panel === id ? "bg-white/25" : "bg-pen-soft text-pen")}>{count}</span> : null}
    </button>
  );

  const side = (
    <>
      {forecasts.length > 0 && (
        <section className="rounded-md border border-rule bg-sheet p-3">
          <h3 className="mb-2 flex items-center gap-1.5 text-sm font-semibold">
            <CalendarClock className="size-4 text-pen" aria-hidden /> Prévu pour cette séance
          </h3>
          <ul className="space-y-2">
            {forecasts.map((f) => (
              <li key={f.id} className="text-sm">
                <p>
                  {f.content} <span className="text-ink-soft">({fmtDay(f.planned_date)})</span>
                </p>
                <button type="button" className="text-xs font-semibold text-pen underline" onClick={() => takeForecast(f)}>
                  Reprendre dans la note
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
      {kind === "seance" && <PrepareNext items={prep} onChange={setPrep} suggestion={nextDate} />}
      {familyMsg !== "" && (
        <div className="rounded-md border border-pen/40 bg-pen-soft/40 p-3">
          <div className="mb-1 flex items-center justify-between gap-2">
            <span className="flex items-center gap-1.5 text-sm font-semibold">
              <MessageCircle className="size-4 text-pen" aria-hidden /> Message pour les parents
            </span>
            <button type="button" className="text-xs text-ink-soft underline hover:text-late" onClick={() => setFamilyMsg("")}>
              Retirer
            </button>
          </div>
          <textarea
            value={familyMsg}
            onChange={(e) => setFamilyMsg(e.target.value)}
            rows={Math.min(12, Math.max(4, familyMsg.split("\n").length + 1))}
            className="w-full rounded-md border border-rule bg-sheet p-2 text-sm"
            aria-label="Message pour les parents"
          />
          <p className="mt-1 text-xs text-ink-soft">Enregistré avec la note ; tu l'envoies ensuite depuis « Envoi aux familles » (WhatsApp, e-mail).</p>
        </div>
      )}
    </>
  );

  return (
    <div className={cx("flex flex-col", compact ? "h-full" : "")}>
      {draft && (
        <div className="mb-3 flex flex-wrap items-center gap-2 rounded-md bg-pen-soft p-3 text-sm">
          <span className="flex-1">Un brouillon non enregistré du {fmtDateTime(draft.saved_at)} a été retrouvé.</span>
          <Button
            size="sm"
            variant="primary"
            onClick={() => {
              setHtml(draft.html);
              if (draft.note_date) setDay(draft.note_date);
              if (draft.jots) setJots(draft.jots);
              if (draft.photos?.length) setPhotos(draft.photos);
              setDraft(null);
            }}
          >
            Reprendre le brouillon
          </Button>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              void db.drafts.delete(draftKey);
              setDraft(null);
            }}
          >
            Supprimer
          </Button>
        </div>
      )}
      {reopened && (
        <p className="mb-3 rounded-md bg-pen-soft px-3 py-2 text-sm">La note de ce jour existe déjà : tu la complètes ici, sans créer de nouvelle note.</p>
      )}

      {/* En-tête : date à gauche, rédaction (assistant, Claude, versions) à droite. */}
      <div className="mb-3 flex flex-wrap items-end gap-2">
        <Field label="Date" className="w-44">
          <Input type="date" value={day} onChange={(e) => setDay(e.target.value)} required />
        </Field>
        <div className="ml-auto flex flex-wrap items-center gap-1.5">
          {canAssist && (
            <Button
              size="sm"
              onClick={cleanUp}
              disabled={busy || empty}
              title="Rédige la note complète en trois rubriques : Activités, Observations, Prévisions"
            >
              <Sparkles className="size-4" />
              {busy ? "Mise au propre…" : "Mettre au propre"}
            </Button>
          )}
          <details className="relative">
            <summary className="inline-flex h-8 cursor-pointer list-none items-center gap-1.5 rounded-md border border-rule px-2.5 text-sm font-semibold hover:border-pen">
              <Copy className="size-4" aria-hidden /> Claude
            </summary>
            <div className="absolute right-0 z-20 mt-1 w-64 space-y-1 rounded-md border border-rule bg-sheet p-2 shadow-lg">
              <p className="px-1 pb-1 text-xs text-ink-soft">Copie la note seule (nom de l'enfant masqué), à coller dans ta conversation Claude habituelle.</p>
              <Button
                size="sm"
                variant="ghost"
                className="w-full justify-start"
                disabled={empty}
                onClick={async () => {
                  await copyForClaude("note", sourceText(), patient);
                  toast("Note copiée. Colle-la dans Claude, puis copie sa réponse et clique sur « Coller le message pour les parents ».");
                }}
              >
                <Copy className="size-4" /> Copier la note
              </Button>
              <Button
                size="sm"
                variant="ghost"
                className="w-full justify-start"
                onClick={async () => {
                  try {
                    setFamilyMsg(await pasteFromClaude(patient));
                    toast("Message repris, avec le prénom. Il sera enregistré avec la note.");
                  } catch (e) {
                    toast((e as Error).message, "error");
                  }
                }}
              >
                <MessageCircle className="size-4" /> Coller le message pour les parents
              </Button>
              <Button
                size="sm"
                variant="ghost"
                className="w-full justify-start"
                onClick={async () => {
                  try {
                    const out = await pasteFromClaude(patient);
                    setBeforeCleanup(html);
                    setHtml(textToHtml(out));
                    toast("Réponse reprise dans la note. Relis-la avant d'enregistrer.");
                  } catch (e) {
                    toast((e as Error).message, "error");
                  }
                }}
              >
                <ClipboardPaste className="size-4" /> Remplacer la note par la réponse
              </Button>
            </div>
          </details>
          {beforeCleanup !== null && (
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                setHtml(beforeCleanup);
                setBeforeCleanup(null);
              }}
              title="Revenir au texte avant la mise au propre"
            >
              <Undo2 className="size-4" /> Texte d'origine
            </Button>
          )}
          {note && (
            <Button size="sm" variant="ghost" onClick={() => setShowHistory(true)}>
              <History className="size-4" /> Versions
            </Button>
          )}
        </div>
      </div>

      <div className={cx(compact ? "flex min-h-0 flex-1 flex-col" : "lg:grid lg:grid-cols-[minmax(0,1fr)_17rem] lg:items-start lg:gap-5")}>
        <div className="min-w-0">
          {/* Sur téléphone et en côte à côte, le rappel de la dernière séance reste au-dessus du texte. */}
          {recap && <div className={cx(!compact && "lg:hidden")}>{recap}</div>}

          {kind === "seance" && (
            <div className="mb-2 flex flex-wrap gap-1.5">
              {toolBtn("mots", "Mots-clés", Tags, jots.length)}
              {toolBtn("activites", "Activités", ListPlus)}
              {toolBtn("photos", "Photos", Camera, photos.length)}
              {goals.length > 0 && toolBtn("objectifs", "Objectifs", Target, goalIds.length)}
            </div>
          )}
          {kind !== "seance" && <div className="mb-2">{toolBtn("photos", "Photos", Camera, photos.length)}</div>}

          {panel && (
            <div className="mb-3 rounded-md border border-rule bg-paper p-3">
              {panel === "mots" && <QuickCapture jots={jots} onChange={setJots} />}
              {panel === "activites" && <ActivityPicker patientId={patient.id} onInsert={insertActivity} />}
              {panel === "photos" && (
                <NotePhotoPicker
                  noteId={note?.id}
                  pending={photos}
                  onAdd={addPhotos}
                  onRemovePending={(id) => setPhotos((ps) => ps.filter((p) => p.id !== id))}
                  label={label}
                />
              )}
              {panel === "objectifs" && (
                <div>
                  <p className="mb-1 text-sm text-ink-soft">Objectifs travaillés pendant cette séance :</p>
                  <div className="flex flex-wrap gap-1.5">
                    {goals.map((g) => {
                      const on = goalIds.includes(g.id);
                      return (
                        <button
                          key={g.id}
                          type="button"
                          aria-pressed={on}
                          onClick={() => setGoalIds((ids) => (on ? ids.filter((x) => x !== g.id) : [...ids, g.id]))}
                          className={cx(
                            "rounded-full border px-3 py-1 text-left text-sm",
                            on ? "border-pen bg-pen-soft font-semibold text-pen" : "border-rule text-ink-soft hover:border-pen",
                          )}
                        >
                          {g.title}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
          )}

          <div className={cx(compact && "min-h-0 flex-1 overflow-y-auto")}>
            <RichEditor
              value={html}
              onChange={setHtml}
              autoFocus={autoFocus && !note}
              onEditor={onEditor}
              minHeight={compact ? "16rem" : "18rem"}
              placeholder={kind === "seance" ? "Activités, Observations, Prévisions… Écris ou dicte." : "Écrire ou dicter…"}
            />
          </div>

          {/* Téléphone et côte à côte : prévisions et « à préparer » sous le texte. */}
          <div className={cx("mt-3 space-y-3", !compact && "lg:hidden")}>{side}</div>
        </div>

        {/* Ordinateur : colonne d'infos à droite du texte. */}
        {!compact && (
          <aside className="hidden space-y-3 lg:block">
            {recap}
            {side}
          </aside>
        )}
      </div>

      {/* Barre collée en bas : reste visible même avec un texte très long sur téléphone. */}
      <div className="sticky bottom-0 z-10 -mx-1 mt-3 flex items-center justify-end gap-2 border-t border-rule bg-sheet/95 px-1 py-3 backdrop-blur pb-[max(0.75rem,env(safe-area-inset-bottom))]">
        {dirty && <span className="mr-auto text-sm text-ink-soft">Modifications non enregistrées</span>}
        <Button variant="ghost" onClick={() => guard.askBeforeClose(onDone)}>
          Fermer
        </Button>
        <Button variant="primary" onClick={() => void save()}>
          Enregistrer
        </Button>
      </div>

      {guard.dialog}
      {note && (
        <VersionsDialog
          noteId={note.id}
          open={showHistory}
          onClose={() => setShowHistory(false)}
          onRestore={(h) => {
            setHtml(h);
            setShowHistory(false);
            toast("Version reprise dans l'éditeur. Enregistre pour la conserver.");
          }}
        />
      )}
    </div>
  );
}

type PrepItem = { content: string; date: string };
type Panel = "mots" | "activites" | "photos" | "objectifs" | null;

/**
 * « À préparer pour la prochaine séance » : chaque ligne devient une prévision, affichée sur
 * l'accueil le jour choisi. La date est proposée (prochaine séance habituelle), jamais imposée.
 */
function PrepareNext({ items, onChange, suggestion }: { items: PrepItem[]; onChange: (i: PrepItem[]) => void; suggestion: string | null }) {
  const [text, setText] = useState("");
  const [date, setDate] = useState("");
  const add = () => {
    if (!text.trim()) return;
    if (!date) return toast("Choisis la date de la prochaine séance.", "error");
    onChange([...items, { content: text.trim(), date }]);
    setText("");
  };
  return (
    <section className="rounded-md border border-rule bg-sheet p-3">
      <h3 className="mb-1 flex items-center gap-1.5 text-sm font-semibold">
        <PackageCheck className="size-4 text-pen" aria-hidden /> À préparer pour la prochaine séance
      </h3>
      {items.length > 0 && (
        <ul className="mb-2 space-y-1 text-sm">
          {items.map((it, i) => (
            <li key={i} className="flex items-start gap-1.5">
              <span className="flex-1">
                {it.content} <span className="text-ink-soft">({fmtDay(it.date)})</span>
              </span>
              <button type="button" aria-label="Retirer" className="text-ink-soft hover:text-late" onClick={() => onChange(items.filter((_, j) => j !== i))}>
                <X className="size-4" />
              </button>
            </li>
          ))}
        </ul>
      )}
      <Input
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => e.key === "Enter" && (e.preventDefault(), add())}
        placeholder="Ex. imprimer les labyrinthes niveau 3"
        aria-label="À préparer"
        className="mb-2"
      />
      <div className="flex flex-wrap items-center gap-2">
        <Input type="date" value={date} onChange={(e) => setDate(e.target.value)} className="h-9 w-40" aria-label="Date de la prochaine séance" />
        {suggestion && date !== suggestion && (
          <button type="button" className="text-xs font-semibold text-pen underline" onClick={() => setDate(suggestion)}>
            Prochaine séance : {fmtDay(suggestion)}
          </button>
        )}
        <Button size="sm" onClick={add} disabled={!text.trim()}>
          <Plus className="size-4" /> Ajouter
        </Button>
      </div>
      <p className="mt-1 text-xs text-ink-soft">Enregistré avec la note ; apparaît sur l'accueil le jour choisi.</p>
    </section>
  );
}

function VersionsDialog({ noteId, open, onClose, onRestore }: { noteId: string; open: boolean; onClose: () => void; onRestore: (html: string) => void }) {
  const versions = useNoteVersions(open ? noteId : undefined);
  return (
    <Modal open={open} onClose={onClose} title="Versions précédentes" wide>
      {versions.length === 0 ? (
        <p className="text-ink-soft">Aucune version précédente : la note n'a pas encore été modifiée.</p>
      ) : (
        <ul className="space-y-3">
          {versions.map((v) => (
            <li key={v.id} className="rounded-md border border-rule p-3">
              <div className="mb-2 flex items-center justify-between gap-2">
                <span className="text-sm text-ink-soft">Enregistrée le {fmtDateTime(v.saved_at)}</span>
                <Button size="sm" onClick={() => onRestore(v.content_html)}>
                  Reprendre cette version
                </Button>
              </div>
              <div className="prose-note line-clamp-6 text-sm" dangerouslySetInnerHTML={{ __html: sanitize(v.content_html) }} />
            </li>
          ))}
        </ul>
      )}
    </Modal>
  );
}

function escapeHtml(s: string) {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** N'autorise que les balises produites par l'éditeur (protection si une donnée est altérée). */
export function sanitize(html: string): string {
  const doc = new DOMParser().parseFromString(html, "text/html");
  const allowed = new Set(["P", "BR", "STRONG", "B", "EM", "I", "U", "S", "UL", "OL", "LI", "SPAN"]);
  const walk = (el: Element) => {
    [...el.children].forEach((c) => {
      if (!allowed.has(c.tagName)) {
        c.replaceWith(doc.createTextNode(c.textContent ?? ""));
        return;
      }
      const color = (c as HTMLElement).style?.color;
      [...c.attributes].forEach((a) => c.removeAttribute(a.name));
      if (color && c.tagName === "SPAN") (c as HTMLElement).style.color = color;
      walk(c);
    });
  };
  walk(doc.body);
  return doc.body.innerHTML;
}

/**
 * Note de séance d'un jour : si elle existe déjà (même patient, même date), elle est rouverte
 * pour être complétée, au lieu de créer une deuxième note. Le choix est fait une seule fois,
 * à l'ouverture.
 */
export function useSameDayNote(patientId: string | undefined, day: string, enabled: boolean): { ready: boolean; note: Note | null } {
  const found = useLiveQuery(
    async () =>
      enabled && patientId
        ? ((await db.notes.where("note_date").equals(day).toArray()).find((n) => n.patient_id === patientId && n.kind === "seance" && !n.deleted_at) ?? null)
        : null,
    [patientId, day, enabled],
  );
  const [frozen, setFrozen] = useState<{
    key: string;
    note: Note | null;
  } | null>(null);
  const key = `${patientId}|${day}|${enabled}`;
  useEffect(() => {
    if (found !== undefined && frozen?.key !== key) setFrozen({ key, note: found });
  }, [found, frozen?.key, key]);
  if (!enabled) return { ready: true, note: null };
  return frozen?.key === key ? { ready: true, note: frozen.note } : { ready: false, note: null };
}

/** NoteEditor qui rouvre la note du jour si elle existe déjà. */
export function SessionNoteEditor(props: Parameters<typeof NoteEditor>[0]) {
  const day = props.defaultDate ?? localDay();
  const { ready, note } = useSameDayNote(props.patient.id, day, !props.note && (props.kind ?? "seance") === "seance");
  if (!ready) return <p className="py-6 text-center text-ink-soft">Ouverture…</p>;
  return <NoteEditor {...props} note={props.note ?? note} reopened={!props.note && note !== null} key={note?.id ?? "nouvelle"} />;
}

/** Note dans une fenêtre : la croix et Échap passent par « Enregistrer avant de fermer ? ». */
export function NoteModal({
  patient,
  note,
  kind = "seance",
  onDone,
  defaultDate,
}: {
  patient: Patient | null;
  note?: Note | null;
  kind?: NoteKind;
  onDone: () => void;
  defaultDate?: string;
}) {
  const closeRef = useRef<(() => void) | null>(null);
  const title = patient ? `${note ? "Modifier la note" : kind === "seance" ? "Note de séance" : "Note générale"} — ${fullName(patient)}` : "";
  return (
    <Modal open={patient !== null} onClose={() => closeRef.current?.()} title={title} wide={kind === "seance" ? "xl" : true}>
      {patient && <SessionNoteEditor patient={patient} note={note} kind={kind} onDone={onDone} closeRef={closeRef} defaultDate={defaultDate} />}
    </Modal>
  );
}
