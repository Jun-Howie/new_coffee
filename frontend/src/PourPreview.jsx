import { useEffect, useRef, useState } from 'react';
import { createBrewStage } from './stage-webgpu/index.js';

const STAGE_ACTIONS = [
  { key: 'idle',          label: '0 待机',   stageId: 'idle',          opts: { mode: 'hold' } },
  { key: 'place_dripper', label: '1 放滤杯', stageId: 'place_dripper', opts: {} },
  { key: 'place_paper',   label: '2 放滤纸', stageId: 'place_paper',   opts: {} },
  { key: 'rinse',         label: '3 润纸',   stageId: 'rinse',         opts: {} },
  { key: 'discard_rinse', label: '4 倒水',   stageId: 'discard_rinse', opts: {} },
  { key: 'add_grounds',   label: '5 加粉',   stageId: 'add_grounds',   opts: {} },
  { key: 'pour_1',        label: '6 首段',   stageId: 'pour',          opts: { round: 1 } },
  { key: 'bloom',         label: '7 闷蒸',   stageId: 'bloom',         opts: {} },
  { key: 'pour_2',        label: '8a 二段',  stageId: 'pour',          opts: { round: 2 } },
  { key: 'wait_level',    label: '8b 等水位', stageId: 'wait_level',   opts: { round: 3 } },
  { key: 'pour_3',        label: '8c 三段',  stageId: 'pour',          opts: { round: 3 } },
  { key: 'drawdown',      label: '9a 滴滤',  stageId: 'drawdown',      opts: {} },
  { key: 'serve',         label: '9b 出杯',  stageId: 'serve',         opts: {} },
];

const STAGE_INTERACTIONS = [
  ['listening',       '聆听'],
  ['answering',       '答疑'],
  ['warn_stop_water', '停水警告'],
  ['warn_stabilize',  '扶稳器具'],
  ['fix_paper',       '整理滤纸'],
  ['confirm_lock',    '进度锁定'],
  ['ask_last_drip',   '最后几滴'],
  ['hint_carafe',     '提醒倒水'],
];

const HIGHLIGHT_TARGETS = [
  ['carafe',   '分享壶'],
  ['kettle',   '手冲壶'],
  ['dripper',  '滤杯'],
  ['paper',    '滤纸'],
  ['mat',      '陶瓷垫'],
  ['dock',     'Y 形暂放架'],
  ['rack',     '滤纸架'],
  ['pail',     '废水桶'],
  ['dose_cup', '粉杯'],
  ['cup',      '品尝纸杯'],
];

const query = new URLSearchParams(location.search);

export default function PourPreview() {
  const host = useRef(null);
  const stageRef = useRef(null);

  const [ready, setReady] = useState(false);
  const [error, setError] = useState('');
  const [collapsed, setCollapsed] = useState(true);

  const [caption, setCaption] = useState('准备开始');
  const [activeKey, setActiveKey] = useState('idle');
  const [formation, setFormation] = useState('A');
  const [loopPour, setLoopPour] = useState(false);
  const [canStop, setCanStop] = useState(false);

  const [insetMode, setInsetMode] = useState('auto');
  const [insetAnchor, setInsetAnchor] = useState('top-left');
  const [insetInfo, setInsetInfo] = useState('无');

  const [highlightTarget, setHighlightTarget] = useState('carafe');
  const [activeInteraction, setActiveInteraction] = useState('');

  useEffect(() => {
    let alive = true;
    setReady(false);
    setError('');

    const stage = createBrewStage(host.current, {
      fitViewport: true,
      insetAnchor: 'top-left',
      paperPhysics: query.get('paperPhysics') || undefined,
    });
    stageRef.current = stage;

    const unsubs = [
      stage.on('transitionStart', ({ movingUtensils }) => {
        if (!alive) return;
        setCaption(`器具归位中 (${movingUtensils.join(', ')})`);
      }),
      stage.on('transitionEnd', ({ formation: f }) => {
        if (!alive) return;
        if (f) setFormation(f);
      }),
      stage.on('beat', ({ label }) => {
        if (!alive) return;
        if (label) setCaption(label);
      }),
      stage.on('loopChange', ({ canStop }) => {
        if (alive) setCanStop(canStop);
      }),
      stage.on('insetChange', ({ preset, visible }) => {
        if (!alive) return;
        setInsetInfo(visible ? (preset === 'paper_wall' ? '滤纸壁' : '粉床') : '无');
      }),
    ];

    stage.ready.then(() => {
      if (!alive) {
        stage.dispose();
        return;
      }
      const presetHighlight = query.get('highlight');
      if (presetHighlight && HIGHLIGHT_TARGETS.some(([t]) => t === presetHighlight)) {
        setHighlightTarget(presetHighlight);
        stage.highlight(presetHighlight);
      }
      setReady(true);
    }).catch(reason => {
      if (alive) setError(reason?.message || '舞台加载失败');
    });

    return () => {
      alive = false;
      for (const off of unsubs) off();
      stage.dispose();
      stageRef.current = null;
    };
  }, []);

  function runStage(item) {
    setActiveKey(item.key);
    const opts = {
      ...item.opts,
      ...(loopPour && (item.stageId === 'pour' || item.stageId === 'rinse') ? { loopMiddle: true } : {}),
    };
    void stageRef.current?.enterStage(item.stageId, opts);
  }

  function applyInset(modeKey) {
    setInsetMode(modeKey);
    if (modeKey === 'auto') stageRef.current?.setInset(null, { mode: 'auto' });
    else if (modeKey === 'off') stageRef.current?.setInset(null, { mode: 'pinned' });
    else stageRef.current?.setInset(modeKey, { mode: 'pinned' });
  }

  function toggleAnchor() {
    const next = insetAnchor === 'top-left' ? 'top-right' : 'top-left';
    setInsetAnchor(next);
    const preset = insetMode === 'auto' || insetMode === 'off' ? null : insetMode;
    stageRef.current?.setInset(preset, {
      mode: insetMode === 'auto' ? 'auto' : 'pinned',
      anchor: next,
    });
  }

  function changeHighlightTarget(nextTarget) {
    setHighlightTarget(nextTarget);
    stageRef.current?.highlight(nextTarget, { selection: true });
  }

  function toggleInteraction(kind) {
    if (activeInteraction === kind) {
      setActiveInteraction('');
      stageRef.current?.clearInteraction('preview-ui');
      stageRef.current?.setHardBlocked(false);
    } else {
      setActiveInteraction(kind);
      stageRef.current?.setHardBlocked(kind === 'confirm_lock');
      stageRef.current?.setInteraction(kind, {
        owner: 'preview-ui',
        held: true,
        focusTarget: kind === 'fix_paper' ? 'paper' : kind === 'hint_carafe' ? 'carafe' : null,
      });
    }
  }

  function handleReset() {
    setActiveKey('idle');
    setFormation('A');
    setActiveInteraction('');
    setInsetMode('auto');
    void stageRef.current?.reset();
  }

  return (
    <main className="preview" aria-label="小熊 3-1-3 面对面手冲舞台">
      <div className="stage" ref={host} />
      {!ready && <p className="stage-status" role="status">{error || '正在加载 3-1-3 手冲舞台…'}</p>}

      <aside className={`dock-panel${collapsed ? ' is-collapsed' : ''}`} aria-label="舞台控制与器具高亮">
        <header className="dock-header">
          {!collapsed && <div className="dock-status">
            <span className="badge">阵型 {formation}</span>
            <span className="badge subtle">小窗：{insetInfo}</span>
            <span className="dock-caption" title={caption}>{caption}</span>
          </div>}
          <button
            className="icon-btn"
            type="button"
            aria-label={collapsed ? '动作控制' : '收起动作控制'}
            aria-expanded={!collapsed}
            onClick={() => setCollapsed(v => !v)}
          >{collapsed ? '动作控制' : '收起'}</button>
        </header>

        {!collapsed && (
          <fieldset className="dock-body" disabled={!ready}>
            <section className="dock-section">
              <div className="section-head">
                <span className="section-title">冲煮阶段</span>
                <div className="section-actions">
                  <label className="inline-check">
                    <input type="checkbox" checked={loopPour} onChange={e => {
                      setLoopPour(e.target.checked);
                      stageRef.current?.setLoopMiddle(e.target.checked);
                    }} />
                    中段循环
                  </label>
                  <button
                    className="pill accent"
                    type="button"
                    disabled={!canStop}
                    onClick={() => {
                      setLoopPour(false);
                      void stageRef.current?.finishCurrentAction();
                    }}
                  >停水收壶</button>
                  <button className="pill" type="button" onClick={handleReset}>复位</button>
                </div>
              </div>
              <div className="pill-grid">
                {STAGE_ACTIONS.map(item => (
                  <button
                    key={item.key}
                    className={`pill${activeKey === item.key ? ' is-active' : ''}`}
                    type="button"
                    onClick={() => runStage(item)}
                  >{item.label}</button>
                ))}
              </div>
            </section>

            <section className="dock-section split-row">
              <div className="sub-group">
                <span className="section-title">阵型飞跃</span>
                <div className="segmented">
                  {['A', 'B', 'C', 'D'].map(f => (
                    <button
                      key={f}
                      className={`pill${formation === f ? ' is-active' : ''}`}
                      type="button"
                      onClick={() => { setFormation(f); void stageRef.current?.repositionUtensils(f); }}
                    >{f}</button>
                  ))}
                </div>
              </div>
              <div className="sub-group">
                <span className="section-title">特写小窗</span>
                <div className="inline-row">
                  <select className="dock-select" aria-label="特写小窗" value={insetMode} onChange={e => applyInset(e.target.value)}>
                    <option value="auto">自动</option>
                    <option value="paper_wall">钉住·滤纸壁</option>
                    <option value="coffee_bed">钉住·粉床</option>
                    <option value="off">隐藏</option>
                  </select>
                  <button className="pill" type="button" onClick={toggleAnchor}>
                    {insetAnchor === 'top-left' ? '左上' : '右上'}
                  </button>
                </div>
              </div>
            </section>

            <section className="dock-section">
              <div className="section-head">
                <span className="section-title">器具高亮</span>
                <div className="inline-row">
                  <select
                    className="dock-select"
                    aria-label="高亮器具"
                    value={highlightTarget}
                    onChange={e => changeHighlightTarget(e.target.value)}
                  >
                    {HIGHLIGHT_TARGETS.map(([id, name]) => (
                      <option key={id} value={id}>{name}</option>
                    ))}
                  </select>
                  <button
                    className="pill primary"
                    type="button"
                    onClick={() => stageRef.current?.highlight(highlightTarget)}
                  >高亮一次</button>
                </div>
              </div>
            </section>

            <section className="dock-section">
              <div className="section-head">
                <span className="section-title">交互叠加</span>
                {activeInteraction && (
                  <button className="pill" type="button" onClick={() => toggleInteraction(activeInteraction)}>清除叠加</button>
                )}
              </div>
              <div className="pill-grid cols-4">
                {STAGE_INTERACTIONS.map(([kind, label]) => (
                  <button
                    key={kind}
                    className={`pill${activeInteraction === kind ? ' is-active' : ''}`}
                    type="button"
                    onClick={() => toggleInteraction(kind)}
                  >{label}</button>
                ))}
              </div>
            </section>
          </fieldset>
        )}
      </aside>
    </main>
  );
}
