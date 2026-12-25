// OutingInfo — when to leave, when it runs, where it is, and its notes, for a
// booking or the travel that leads to it (design/EVENTS-2026-12.md §2, Shown).
import { travelFor } from '../../../core/index.js';
import { fmtTime, sessionText } from '../../format.js';

/** Nothing is sent anywhere until this is pressed. */
const mapUrl = (place) => `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(place)}`;

export default function OutingInfo({ sched, booking }) {
  const travel = travelFor(sched, booking.id);
  const { start, end, place, stayMin } = booking.outing;
  return (
    <div className="fieldrow outinginfo">
      {travel && <p>Leave {fmtTime(travel.startTime)} · arrive {fmtTime(travel.endTime)}</p>}
      {start !== null && <p>{stayMin === null ? 'Runs' : 'Open'} {sessionText({ start, end })}</p>}
      {place && (
        <p>
          {place}{' '}
          <a href={mapUrl(place)} target="_blank" rel="noopener noreferrer" aria-label={`Map of ${place} (opens a new tab)`}>map</a>
        </p>
      )}
      {booking.details && <p className="outingnotes">{booking.details}</p>}
    </div>
  );
}
