import { computed, signal } from '@preact/signals';
import { machine } from '../../services/ApiService.js';
import { PHASE } from './constants.js';
import IdleSection from './IdleSection.jsx';
import LogPanel from './LogPanel.jsx';
import Footer from './Footer.jsx';
import ResultsPanel from './ResultsPanel.jsx';
import ModeSelector, { CAL_MODE } from './ModeSelector.jsx';
import CustomSection from './CustomSection.jsx';
import { usePumpFlowCalibration } from './usePumpFlowCalibration.js';
import { STEP, useCustomCalibration } from './useCustomCalibration.js';

const connected = computed(() => machine.value.connected);
// Module-level so the chosen method survives a remount (e.g. a browser back-out): otherwise it
// resets to Guided and strands the user on the guided intro, whose Cancel is an upstream no-op.
const calMode = signal(CAL_MODE.GUIDED);

export default function PumpFlowCalibration({ currentCoeffs, onApplied }) {
  const mode = calMode.value;
  const setMode = v => (calMode.value = v);

  // Both hooks are instantiated every render (hook rules); only the selected one
  // is ever driven. The unselected one sits idle and does nothing.
  const guided = usePumpFlowCalibration({ currentCoeffs, onApplied });
  const custom = useCustomCalibration({ currentCoeffs, onApplied });

  // Lock the method switch once either flow has started, so it can't change mid-run.
  const selectorDisabled = guided.phase !== PHASE.IDLE || custom.step !== STEP.IDLE;

  return (
    <div className='p-4'>
      <ModeSelector mode={mode} setMode={setMode} disabled={selectorDisabled} />

      {mode === CAL_MODE.GUIDED ? (
        <>
          {guided.phase === PHASE.IDLE && <IdleSection currentCoeffs={currentCoeffs} />}
          {guided.logs.length > 0 && <LogPanel logs={guided.logs} />}
          {guided.phase === PHASE.DONE && guided.results && (
            <ResultsPanel results={guided.results} currentCoeffs={currentCoeffs} />
          )}
          <Footer
            phase={guided.phase}
            saving={guided.saving}
            saved={guided.saved}
            connected={connected.value}
            onStart={guided.start}
            onApply={guided.apply}
            onClose={() => guided.reset()}
          />
        </>
      ) : (
        <CustomSection custom={custom} currentCoeffs={currentCoeffs} />
      )}
    </div>
  );
}
