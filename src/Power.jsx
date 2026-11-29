import { useState } from 'react'
import { Lock, Moon, LogOut, RotateCcw, Power as PowerIcon } from 'lucide-react'
import Sortable from './Sortable.jsx'
import { t } from './i18n.js'

// lock, sleep, sign out, restart, shut down; the last three need a second press within 4 s
const ITEMS = [['lock', Lock, 'Lock'], ['sleep', Moon, 'Sleep'], ['signout', LogOut, 'Sign out', true], ['restart', RotateCcw, 'Restart', true], ['shutdown', PowerIcon, 'Shut down', true]]

export default function Power() {
  const [armed, setArmed] = useState(null)
  const press = (id, confirm) => {
    if (confirm && armed !== id) { setArmed(id); setTimeout(() => setArmed((a) => (a === id ? null : a)), 4000); return }
    setArmed(null); window.art?.power(id)
  }
  return (
    // one short, see-through row, an accent outline like the Global Player's buttons; armed = filled
    <Sortable name="power" className="grid grid-cols-5 gap-2">
      {ITEMS.map(([id, Icon, label, confirm]) => (
        <button key={id} onClick={() => press(id, confirm)}
          className={`flex h-[72px] min-w-0 flex-col items-center justify-center gap-1.5 rounded-2xl px-1.5 transition ${armed === id ? 'bg-accent text-ink' : 'bg-transparent shadow-[inset_0_0_0_1.5px_var(--color-accent)] hover:shadow-[inset_0_0_0_2.5px_var(--color-accent)]'}`}>
          <Icon size={22} className={armed === id ? '' : 'text-accent'} />
          <span className="w-full truncate text-center text-xs font-semibold">{armed === id ? t('Press again') : t(label)}</span>
        </button>
      ))}
    </Sortable>
  )
}
