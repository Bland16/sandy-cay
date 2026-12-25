// TaskCard — a placed task on the grid. Type tint + icon badges (icon carries
// meaning, tint reinforces — FRONTEND-SPEC §9). Clicking the body opens the task
// panel; the bottom-left check control cycles completion (case 3D).
import Icon from '../Icon.jsx';
import { fmtRange, fmtTime } from '../format.js';

const PROTECTED = ['rest', 'break', 'recovery'];

export function isProtected(task) {
  return task.tags.some((t) => PROTECTED.includes(t));
}
export function isChunk(task) {
  return !!task.parentId && !task.isOccurrence;
}

export function cardKind(task) {
  if (isProtected(task)) return 'protected';
  if (task.pinned) return 'pinned';
  return task.type === 'fixed' ? 'fixed' : 'flexible';
}

function Badges({ task }) {
  const b = [];
  if (task.type === 'fixed' && !task.isOccurrence) b.push(<span key="a" className="b" title="Fixed"><Icon name="anchor" /></span>);
  if (task.isOccurrence || task.recurrence) b.push(<span key="l" className="b" title="Recurring"><Icon name="loop" /></span>);
  if (task.pinned) b.push(<span key="p" className="b pin" title="Pinned"><Icon name="lock" /></span>);
  if (isProtected(task)) b.push(<span key="h" className="b" title="Protected"><Icon name="hammock" /></span>);
  if (isChunk(task)) b.push(<span key="c" className="b" title="Project chunk"><Icon name="castle" /></span>);
  if (task.schedulingWarning) b.push(<span key="w" className="b flag" title="Won't fit"><Icon name="flag" /></span>);
  if (task.completion === 'partial') b.push(<span key="s" className="b" title="Partial"><Icon name="starfish" /></span>);
  if (task.completion === 'done') b.push(<span key="d" className="b done" title="Done"><Icon name="check" /></span>);
  if (!b.length) return null;
  return <div className="badges">{b}</div>;
}

/**
 * A placed task.
 *
 * Drag modes (OD-1): the body is always *move*; the wave strip (top) and sand
 * strip (bottom) are the only resize handles. `ghost` renders the drag preview —
 * same visual, no handles, no hit testing.
 */
export default function TaskCard({
  task, style, compact, onOpen, onToggleComplete,
  ghost = false, dragging = false, pressing = false, phase, onMoveStart, onResizeStart,
  tint = null,
  // A session that crosses the 5am anchor is drawn as two boxes of ONE task:
  // `continues` is the head (cut at the bottom), `continued` the tail (cut at
  // the top). Flat edges on the cut side say "this carries on" without
  // pretending to be a second task.
  continued = false, continues = false,
}) {
  const kind = cardKind(task);
  // Recurrence occurrences are virtual (§4.4): moving one writes an exception,
  // which is not part of M2.1, so they stay click-to-open only.
  // Occurrences drag and resize like anything else — a session that ran long or
  // shifted is one session, and writes a per-occurrence exception (§4.4). Only a
  // cross-day move is refused (the exception is keyed to its own date).
  const interactive = !ghost && !!onMoveStart;
  const movable = interactive;
  const cls = [
    'card', kind,
    // Priority above the default earns a mark (§10: the DEFAULT is the quiet
    // state, so P3 carries nothing — marking it would mark almost everything).
    // It is a reminder of what you said, not a claim the engine acted on it:
    // priority orders autoSchedule and nothing else (R-1).
    task.priority >= 4 ? `p${Math.min(5, task.priority)}` : '',
    task.schedulingWarning ? 'warn' : '',
    task.completion === 'done' ? 'done' : '',
    task.completion === 'skipped' ? 'skipped' : '',
    continued ? 'cont-in' : '',
    continues ? 'cont-out' : '',
    compact ? 'compact' : '',
    ghost ? 'ghost' : '',
    ghost && phase ? `ghost-${phase}` : '',
    !ghost && dragging ? 'dragging' : '',
    // Touch hold in progress — the drag hasn't armed yet (see LONG_PRESS_MS).
    !ghost && !dragging && pressing ? 'pressing' : '',
    tint && tint.hex ? 'tinted' : '',
  ].filter(Boolean).join(' ');

  const deadlineChip = task.deadline && !task.isOccurrence;
  // The bucket tint is the card's BASE colour; the fixed/flexible/protected
  // gradients paint over it, so the semantic read survives (and those states
  // carry icon badges anyway — §9, never meaning by colour alone).
  const cardStyle = tint && tint.hex ? { ...style, '--bucket-tint': tint.hex } : style;
  // Colour identifies; it never has to be decoded. The bucket names are on the
  // tooltip so the tint is a convenience, not the only way to know (§9).
  const bucketNames = tint && tint.buckets ? tint.buckets.map((b) => b.label).join(' + ') : '';

  if (ghost) {
    return (
      <div className={cls} style={cardStyle} aria-hidden="true">
        <CardFace task={task} compact={compact} deadlineChip={deadlineChip} />
      </div>
    );
  }

  return (
    <div
      className={cls}
      style={cardStyle}
      role="button"
      tabIndex={0}
      title={bucketNames || undefined}
      /* compact cards hide the .tm line, so the span lives in the name */
      aria-label={[task.title, fmtRange(task), joinedLate(task) && beganText(task), bucketNames].filter(Boolean).join(' · ')}
      aria-grabbed={dragging ? 'true' : undefined}
      onPointerDown={movable ? (e) => onMoveStart(e, task, compact) : undefined}
      onClick={() => onOpen(task)}
      onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onOpen(task); } }}
    >
      {interactive && (
        <>
          <div
            className="wave"
            title="Drag to change the start time"
            onPointerDown={(e) => onResizeStart(e, task, compact, 'start')}
          />
          <div
            className="sand"
            title="Drag to change the end time"
            onPointerDown={(e) => onResizeStart(e, task, compact, 'end')}
          />
        </>
      )}
      <CardFace task={task} compact={compact} deadlineChip={deadlineChip} />
      {/* Travel is marked with its event, never on its own. */}
      {!task.travelTo && <button
        type="button"
        className="checkctl"
        title="Mark done"
        aria-label={`Mark "${task.title}" done`}
        onPointerDown={(e) => e.stopPropagation()}
        onClick={(e) => { e.stopPropagation(); onToggleComplete(task); }}
      >
        {task.completion === 'done' && <Icon name="check" />}
      </button>}
    </div>
  );
}

/** An event that has been going for a while when you arrive. */
const joinedLate = ({ outing, startTime }) => !!outing && outing.start !== null && outing.stayMin === null
  && startTime.getTime() > outing.start && startTime.getTime() < outing.end;
const beganText = ({ outing }) => `began ${fmtTime(new Date(outing.start))}`;

/** The card's contents — shared by the real card and its drag ghost. */
function CardFace({ task, compact, deadlineChip }) {
  return (
    <>
      <Badges task={task} />
      <div className="t">{task.title}</div>
      {!compact && <div className="tm">{fmtRange(task)}</div>}
      {!compact && joinedLate(task) && <div className="sub">{beganText(task)}</div>}
      {!compact && isChunk(task) && <div className="sub">project chunk</div>}
      {!compact && task.schedulingInfo && <div className="sub">{task.schedulingInfo}</div>}
      {!compact && deadlineChip && (
        <span className="chip info"><Icon name="pennant" style={{ width: 8, height: 8 }} /> due {shortDay(task.deadline)}</span>
      )}
    </>
  );
}

function shortDay(d) {
  return ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][d.getDay()];
}
