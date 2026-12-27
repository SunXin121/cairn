import { useCallback, useEffect, useMemo, useRef, useState, type JSX } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import {
  IconCheck,
  IconDownload,
  IconMaximize2,
  IconMinimize2,
  IconPause,
  IconPip,
  IconPlay,
  IconVolume1,
  IconVolume2,
  IconVolumeX,
} from './icons'
import { cn } from './ui'

const PLAYBACK_SPEEDS = [0.75, 1, 1.25, 1.5, 2] as const

export function formatMediaTime(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return '0:00'
  const total = Math.floor(sec)
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  const ss = String(s).padStart(2, '0')
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`
}

function readBufferedEnd(el: HTMLMediaElement): number {
  const dur = el.duration
  if (!Number.isFinite(dur) || dur <= 0 || !el.buffered || el.buffered.length === 0) return 0
  const cur = el.currentTime
  for (let i = 0; i < el.buffered.length; i++) {
    if (el.buffered.start(i) <= cur + 0.5 && el.buffered.end(i) >= cur) {
      return Math.min(1, el.buffered.end(i) / dur)
    }
  }
  return Math.min(1, el.buffered.end(el.buffered.length - 1) / dur)
}

function inferFilenameFromSrc(src: string): string {
  try {
    const clean = src.split(/[?#]/)[0] || ''
    const seg = clean.split('/').filter(Boolean).pop() || ''
    return decodeURIComponent(seg)
  } catch {
    return ''
  }
}

interface ScrubBarProps {
  currentTime: number
  duration: number
  bufferedRatio: number
  onSeek: (nextTime: number) => void
  tone: 'dark' | 'adaptive'
  label: string
}

function ScrubTimeline({ currentTime, duration, bufferedRatio, onSeek, tone, label }: ScrubBarProps) {
  const trackRef = useRef<HTMLDivElement>(null)
  const [scrubbing, setScrubbing] = useState(false)
  const [hoverRatio, setHoverRatio] = useState<number | null>(null)

  const ratioFromClientX = useCallback((clientX: number) => {
    const rect = trackRef.current?.getBoundingClientRect()
    if (!rect || rect.width <= 0) return 0
    return Math.max(0, Math.min(1, (clientX - rect.left) / rect.width))
  }, [])

  const progress = duration > 0 ? Math.max(0, Math.min(1, currentTime / duration)) : 0
  const hoverTime = hoverRatio !== null && duration > 0 ? hoverRatio * duration : null

  return (
    <div
      ref={trackRef}
      role="slider"
      tabIndex={0}
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={Math.round(duration || 0)}
      aria-valuenow={Math.round(currentTime)}
      aria-valuetext={`${formatMediaTime(currentTime)} / ${formatMediaTime(duration)}`}
      onMouseDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
      onPointerEnter={(e) => setHoverRatio(ratioFromClientX(e.clientX))}
      onPointerMove={(e) => {
        const r = ratioFromClientX(e.clientX)
        setHoverRatio(r)
        if (scrubbing && duration > 0) onSeek(r * duration)
      }}
      onPointerLeave={() => {
        if (!scrubbing) setHoverRatio(null)
      }}
      onPointerDown={(e) => {
        e.stopPropagation()
        e.currentTarget.setPointerCapture(e.pointerId)
        setScrubbing(true)
        const r = ratioFromClientX(e.clientX)
        setHoverRatio(r)
        if (duration > 0) onSeek(r * duration)
      }}
      onPointerUp={(e) => {
        e.stopPropagation()
        setScrubbing(false)
      }}
      onPointerCancel={() => setScrubbing(false)}
      onKeyDown={(e) => {
        if (e.key === 'ArrowLeft') {
          e.preventDefault()
          e.stopPropagation()
          onSeek(Math.max(0, currentTime - 5))
        } else if (e.key === 'ArrowRight') {
          e.preventDefault()
          e.stopPropagation()
          onSeek(Math.min(duration || 0, currentTime + 5))
        }
      }}
      className="group/scrub relative flex h-5 w-full cursor-pointer items-center touch-none select-none"
    >
      {/* Hover timestamp bubble */}
      {hoverTime !== null && hoverRatio !== null && (
        <div
          aria-hidden
          style={{ left: `${Math.max(6, Math.min(94, hoverRatio * 100))}%` }}
          className={cn(
            'tabular pointer-events-none absolute -top-6 -translate-x-1/2 rounded-md px-1.5 py-0.5 font-mono text-[10.5px] leading-none font-medium shadow-md',
            tone === 'dark'
              ? 'bg-black/85 text-white ring-1 ring-white/15 backdrop-blur-md'
              : 'glass-popover text-ink',
          )}
        >
          {formatMediaTime(hoverTime)}
        </div>
      )}

      {/* Track rail */}
      <div
        className={cn(
          'relative h-[4px] w-full overflow-hidden rounded-full transition-[height] duration-150 ease-out group-hover/scrub:h-[6px]',
          scrubbing && 'h-[6px]',
          tone === 'dark' ? 'bg-white/20' : 'bg-line',
        )}
      >
        {/* Buffered bar */}
        <div
          aria-hidden
          style={{ width: `${Math.round(bufferedRatio * 1000) / 10}%` }}
          className={cn('absolute inset-y-0 left-0 rounded-full transition-[width] duration-200', tone === 'dark' ? 'bg-white/30' : 'bg-ink-4/35')}
        />
        {/* Hover preview ghost */}
        {hoverRatio !== null && (
          <div
            aria-hidden
            style={{ width: `${Math.round(hoverRatio * 1000) / 10}%` }}
            className={cn('absolute inset-y-0 left-0', tone === 'dark' ? 'bg-white/20' : 'bg-accent/20')}
          />
        )}
        {/* Played progress fill */}
        <div
          aria-hidden
          style={{ width: `${Math.round(progress * 1000) / 10}%` }}
          className="absolute inset-y-0 left-0 rounded-full bg-accent"
        />
      </div>

      {/* Expanding spring thumb */}
      <span
        aria-hidden
        style={{ left: `${Math.round(progress * 1000) / 10}%` }}
        className={cn(
          'pointer-events-none absolute size-3 -translate-x-1/2 rounded-full shadow-[0_1px_4px_rgba(0,0,0,0.35)] transition-transform duration-150 ease-spring',
          tone === 'dark' ? 'bg-white' : 'bg-accent ring-2 ring-surface',
          scrubbing ? 'scale-125' : 'scale-0 group-hover/scrub:scale-100 group-focus-visible/scrub:scale-100',
        )}
      />
    </div>
  )
}

interface VolumeSliderProps {
  volume: number
  muted: boolean
  onToggleMute: () => void
  onVolumeChange: (v: number) => void
  tone: 'dark' | 'adaptive'
}

function VolumeControl({ volume, muted, onToggleMute, onVolumeChange, tone }: VolumeSliderProps) {
  const railRef = useRef<HTMLDivElement>(null)
  const [dragging, setDragging] = useState(false)
  const effective = muted ? 0 : volume

  const setFromClientX = (clientX: number) => {
    const rect = railRef.current?.getBoundingClientRect()
    if (!rect || rect.width <= 0) return
    const next = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width))
    onVolumeChange(Number(next.toFixed(2)))
  }

  const VolIcon = muted || volume === 0 ? IconVolumeX : volume < 0.5 ? IconVolume1 : IconVolume2

  return (
    <div
      className="group/vol flex items-center"
      onMouseDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
    >
      <button
        type="button"
        aria-label={muted || volume === 0 ? '取消静音' : '静音'}
        onClick={onToggleMute}
        className={cn(
          'grid size-8 shrink-0 place-items-center rounded-full transition-[background-color,color,transform] duration-150 ease-spring active:scale-90',
          tone === 'dark' ? 'text-white/90 hover:bg-white/14 hover:text-white' : 'text-ink-2 hover:bg-hover hover:text-ink',
        )}
      >
        <VolIcon width={16} height={16} />
      </button>

      <div
        className={cn(
          'flex items-center overflow-hidden transition-[width,opacity,margin] duration-200 ease-out',
          dragging
            ? 'ml-1 w-16 opacity-100'
            : 'w-0 opacity-0 group-hover/vol:ml-1 group-hover/vol:w-16 group-hover/vol:opacity-100 group-focus-within/vol:ml-1 group-focus-within/vol:w-16 group-focus-within/vol:opacity-100',
        )}
      >
        <div
          ref={railRef}
          role="slider"
          tabIndex={0}
          aria-label="音量"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(effective * 100)}
          onPointerDown={(e) => {
            e.stopPropagation()
            e.currentTarget.setPointerCapture(e.pointerId)
            setDragging(true)
            setFromClientX(e.clientX)
          }}
          onPointerMove={(e) => {
            if (dragging) setFromClientX(e.clientX)
          }}
          onPointerUp={() => setDragging(false)}
          onPointerCancel={() => setDragging(false)}
          onKeyDown={(e) => {
            if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') {
              e.preventDefault()
              e.stopPropagation()
              onVolumeChange(Math.max(0, Number((effective - 0.1).toFixed(2))))
            } else if (e.key === 'ArrowRight' || e.key === 'ArrowUp') {
              e.preventDefault()
              e.stopPropagation()
              onVolumeChange(Math.min(1, Number((effective + 0.1).toFixed(2))))
            }
          }}
          className="relative flex h-5 w-14 cursor-pointer items-center touch-none select-none"
        >
          <div className={cn('relative h-1 w-full overflow-hidden rounded-full', tone === 'dark' ? 'bg-white/25' : 'bg-line')}>
            <div
              style={{ width: `${Math.round(effective * 100)}%` }}
              className={cn('absolute inset-y-0 left-0 rounded-full', tone === 'dark' ? 'bg-white' : 'bg-accent')}
            />
          </div>
        </div>
      </div>
    </div>
  )
}

export function VideoPlayer({
  src,
  poster,
  title,
  className,
}: {
  src: string
  poster?: string
  title?: string
  className?: string
}): JSX.Element {
  const frameRef = useRef<HTMLDivElement>(null)
  const videoRef = useRef<HTMLVideoElement>(null)
  const hideTimerRef = useRef<number>(0)

  const [playing, setPlaying] = useState(false)
  const [currentTime, setCurrentTime] = useState(0)
  const [duration, setDuration] = useState(0)
  const [bufferedRatio, setBufferedRatio] = useState(0)
  const [volume, setVolume] = useState(1)
  const [muted, setMuted] = useState(false)
  const [speed, setSpeed] = useState<number>(1)
  const [speedOpen, setSpeedOpen] = useState(false)
  const [isFullscreen, setIsFullscreen] = useState(false)
  const [dockVisible, setDockVisible] = useState(true)
  const [dockHovered, setDockHovered] = useState(false)
  const [pulse, setPulse] = useState<{ id: number; kind: 'play' | 'pause' } | null>(null)

  const canPip = typeof document !== 'undefined' && Boolean((document as Document & { pictureInPictureEnabled?: boolean }).pictureInPictureEnabled)
  const downloadName = useMemo(() => title || inferFilenameFromSrc(src) || 'video', [title, src])

  const revealDock = useCallback(() => {
    setDockVisible(true)
    if (hideTimerRef.current) window.clearTimeout(hideTimerRef.current)
    hideTimerRef.current = window.setTimeout(() => {
      hideTimerRef.current = 0
      setDockVisible(false)
    }, 2400)
  }, [])

  useEffect(
    () => () => {
      if (hideTimerRef.current) window.clearTimeout(hideTimerRef.current)
    },
    [],
  )

  useEffect(() => {
    const onFsChange = () => {
      const fsEl = document.fullscreenElement
      setIsFullscreen(Boolean(fsEl && frameRef.current && (fsEl === frameRef.current || frameRef.current.contains(fsEl))))
    }
    document.addEventListener('fullscreenchange', onFsChange)
    return () => document.removeEventListener('fullscreenchange', onFsChange)
  }, [])

  const triggerPulse = useCallback((kind: 'play' | 'pause') => {
    setPulse((prev) => ({ id: (prev?.id ?? 0) + 1, kind }))
  }, [])

  const togglePlay = useCallback(() => {
    const v = videoRef.current
    if (!v) return
    revealDock()
    if (v.paused || v.ended) {
      triggerPulse('play')
      void v.play().catch(() => {})
    } else {
      triggerPulse('pause')
      v.pause()
    }
  }, [revealDock, triggerPulse])

  const seekTo = useCallback(
    (nextTime: number) => {
      const v = videoRef.current
      if (!v) return
      const clamped = Math.max(0, Math.min(Number.isFinite(v.duration) ? v.duration : nextTime, nextTime))
      v.currentTime = clamped
      setCurrentTime(clamped)
      revealDock()
    },
    [revealDock],
  )

  const toggleMute = useCallback(() => {
    const v = videoRef.current
    if (!v) return
    const nextMuted = !v.muted && v.volume > 0 ? true : !v.muted
    v.muted = nextMuted
    if (!nextMuted && v.volume === 0) {
      v.volume = 0.8
      setVolume(0.8)
    }
    setMuted(nextMuted)
    revealDock()
  }, [revealDock])

  const changeVolume = useCallback(
    (val: number) => {
      const v = videoRef.current
      if (!v) return
      v.volume = val
      v.muted = val === 0
      setVolume(val)
      setMuted(val === 0)
      revealDock()
    },
    [revealDock],
  )

  const applySpeed = useCallback(
    (nextSpeed: number) => {
      const v = videoRef.current
      if (v) v.playbackRate = nextSpeed
      setSpeed(nextSpeed)
      setSpeedOpen(false)
      revealDock()
    },
    [revealDock],
  )

  const toggleFullscreen = useCallback(() => {
    const frame = frameRef.current
    const v = videoRef.current as (HTMLVideoElement & { webkitEnterFullscreen?: () => void }) | null
    if (!frame) return
    if (document.fullscreenElement) {
      void document.exitFullscreen().catch(() => {})
    } else if (frame.requestFullscreen) {
      void frame.requestFullscreen().catch(() => v?.webkitEnterFullscreen?.())
    } else {
      v?.webkitEnterFullscreen?.()
    }
  }, [])

  const togglePip = useCallback(() => {
    const v = videoRef.current
    if (!v) return
    const doc = document as Document & { pictureInPictureElement?: Element; exitPictureInPicture?: () => Promise<void> }
    if (doc.pictureInPictureElement) {
      void doc.exitPictureInPicture?.().catch(() => {})
    } else if ('requestPictureInPicture' in v) {
      void (v as HTMLVideoElement & { requestPictureInPicture: () => Promise<unknown> }).requestPictureInPicture().catch(() => {})
    }
  }, [])

  const showControls = !playing || dockVisible || dockHovered || speedOpen

  return (
    <div
      ref={frameRef}
      tabIndex={0}
      role="region"
      aria-label={title ? `视频播放器: ${title}` : '视频播放器'}
      data-qj-media-host="1"
      data-qj-player="video"
      onPointerMove={revealDock}
      onPointerDown={(e) => {
        e.stopPropagation()
        revealDock()
      }}
      onMouseLeave={() => {
        if (playing && !speedOpen) setDockVisible(false)
      }}
      onKeyDown={(e) => {
        if (e.key === ' ' || e.key.toLowerCase() === 'k') {
          e.preventDefault()
          e.stopPropagation()
          togglePlay()
        } else if (e.key === 'ArrowLeft') {
          e.preventDefault()
          e.stopPropagation()
          seekTo(currentTime - 5)
        } else if (e.key === 'ArrowRight') {
          e.preventDefault()
          e.stopPropagation()
          seekTo(currentTime + 5)
        } else if (e.key.toLowerCase() === 'm') {
          e.preventDefault()
          e.stopPropagation()
          toggleMute()
        } else if (e.key.toLowerCase() === 'f') {
          e.preventDefault()
          e.stopPropagation()
          toggleFullscreen()
        } else if (e.key === 'Escape' && speedOpen) {
          e.preventDefault()
          e.stopPropagation()
          setSpeedOpen(false)
        }
      }}
      className={cn(
        'group/video relative my-3 overflow-hidden rounded-2xl bg-[#0d0d10] shadow-float ring-1 ring-black/10 outline-none select-none focus-visible:ring-2 focus-visible:ring-accent dark:ring-white/10',
        className,
      )}
    >
      <video
        ref={videoRef}
        src={src}
        poster={poster}
        preload="metadata"
        playsInline
        data-qj-media-internal="1"
        onClick={(e) => {
          e.stopPropagation()
          if (speedOpen) setSpeedOpen(false)
          togglePlay()
        }}
        onDoubleClick={(e) => {
          e.stopPropagation()
          toggleFullscreen()
        }}
        onPlay={() => {
          setPlaying(true)
          revealDock()
        }}
        onPause={() => {
          setPlaying(false)
          setDockVisible(true)
        }}
        onEnded={() => {
          setPlaying(false)
          setDockVisible(true)
        }}
        onLoadedMetadata={(e) => {
          const v = e.currentTarget
          setDuration(Number.isFinite(v.duration) ? v.duration : 0)
          setBufferedRatio(readBufferedEnd(v))
        }}
        onDurationChange={(e) => {
          const v = e.currentTarget
          setDuration(Number.isFinite(v.duration) ? v.duration : 0)
        }}
        onTimeUpdate={(e) => {
          const v = e.currentTarget
          setCurrentTime(v.currentTime)
          setBufferedRatio(readBufferedEnd(v))
        }}
        onProgress={(e) => setBufferedRatio(readBufferedEnd(e.currentTarget))}
        onVolumeChange={(e) => {
          setVolume(e.currentTarget.volume)
          setMuted(e.currentTarget.muted)
        }}
        className={cn('block w-full cursor-pointer object-contain', isFullscreen ? 'h-full max-h-screen' : 'max-h-[70vh] min-h-[180px]')}
      />

      {/* Top subtle floating title badge */}
      {title && (
        <div
          className={cn(
            'pointer-events-none absolute top-3 left-3 z-10 max-w-[calc(100%-24px)] truncate rounded-full bg-black/50 px-3 py-1 text-[12px] font-medium text-white/90 ring-1 ring-white/14 backdrop-blur-md transition-[opacity,transform] duration-200 ease-out',
            showControls ? 'translate-y-0 opacity-100' : '-translate-y-1.5 opacity-0',
          )}
        >
          {title}
        </div>
      )}

      {/* Center inviting Play button when paused */}
      {!playing && (
        <button
          type="button"
          aria-label="播放视频"
          onClick={(e) => {
            e.stopPropagation()
            togglePlay()
          }}
          className="absolute top-1/2 left-1/2 z-10 grid size-14 -translate-x-1/2 -translate-y-1/2 place-items-center rounded-full bg-black/48 text-white shadow-[0_12px_32px_rgba(0,0,0,0.45)] ring-1 ring-white/25 backdrop-blur-md transition-transform duration-200 ease-spring hover:scale-108 active:scale-94"
        >
          <IconPlay width={22} height={22} fill="currentColor" className="translate-x-[1px]" />
        </button>
      )}

      {/* Center kinetic play/pause ripple pulse */}
      {pulse && (
        <div
          key={pulse.id}
          aria-hidden
          className="pointer-events-none absolute top-1/2 left-1/2 z-10 grid size-16 -translate-x-1/2 -translate-y-1/2 place-items-center rounded-full bg-black/52 text-white ring-1 ring-white/25 backdrop-blur-md animate-[qj-kinetic-ripple_480ms_var(--ease-out)_forwards]"
        >
          {pulse.kind === 'play' ? (
            <IconPlay width={24} height={24} fill="currentColor" className="translate-x-[1px]" />
          ) : (
            <IconPause width={24} height={24} fill="currentColor" />
          )}
        </div>
      )}

      {/* Auto-hiding floating frosted-glass control dock */}
      <div
        onMouseEnter={() => setDockHovered(true)}
        onMouseLeave={() => setDockHovered(false)}
        onMouseDown={(e) => e.stopPropagation()}
        onClick={(e) => e.stopPropagation()}
        className={cn(
          'absolute inset-x-3 bottom-3 z-20 flex flex-col gap-1 rounded-xl bg-black/62 px-3 pt-1.5 pb-2 text-white shadow-[0_10px_30px_rgba(0,0,0,0.45),inset_0_1px_0_rgba(255,255,255,0.14)] ring-1 ring-white/14 backdrop-blur-md transition-[opacity,transform] duration-200 ease-out',
          showControls ? 'translate-y-0 opacity-100' : 'pointer-events-none translate-y-2 opacity-0',
        )}
      >
        <ScrubTimeline
          currentTime={currentTime}
          duration={duration}
          bufferedRatio={bufferedRatio}
          onSeek={seekTo}
          tone="dark"
          label="视频进度"
        />

        <div className="flex items-center gap-1">
          <button
            type="button"
            aria-label={playing ? '暂停' : '播放'}
            onClick={togglePlay}
            className="grid size-8 shrink-0 place-items-center rounded-full text-white transition-[background-color,transform] duration-150 ease-spring hover:bg-white/14 active:scale-90"
          >
            {playing ? (
              <IconPause width={16} height={16} fill="currentColor" />
            ) : (
              <IconPlay width={16} height={16} fill="currentColor" className="translate-x-[0.5px]" />
            )}
          </button>

          <VolumeControl volume={volume} muted={muted} onToggleMute={toggleMute} onVolumeChange={changeVolume} tone="dark" />

          <span className="tabular ml-1 font-mono text-[11.5px] text-white/85">
            {formatMediaTime(currentTime)} <span className="text-white/45">/</span> {formatMediaTime(duration)}
          </span>

          <span className="flex-1" />

          {/* Playback speed pill & popover menu */}
          <div className="relative">
            <button
              type="button"
              aria-label="播放倍速"
              aria-expanded={speedOpen}
              onClick={() => setSpeedOpen((v) => !v)}
              className="tabular inline-flex h-7 items-center justify-center rounded-full bg-white/12 px-2.5 text-[11.5px] font-semibold text-white/95 transition-[background-color,transform] duration-150 ease-spring hover:bg-white/22 active:scale-94"
            >
              {speed}x
            </button>

            {speedOpen && (
              <div
                role="menu"
                aria-label="选择播放倍速"
                className="absolute right-0 bottom-9 z-30 flex min-w-[96px] flex-col gap-0.5 rounded-xl bg-black/82 p-1 text-white shadow-2xl ring-1 ring-white/16 backdrop-blur-xl animate-[qj-spring-pop_160ms_var(--ease-spring)_both]"
              >
                {PLAYBACK_SPEEDS.map((s) => (
                  <button
                    key={s}
                    type="button"
                    role="menuitemradio"
                    aria-checked={speed === s}
                    onClick={() => applySpeed(s)}
                    className={cn(
                      'tabular flex h-7 items-center justify-between gap-2 rounded-lg px-2.5 text-[12px] font-medium transition-colors',
                      speed === s ? 'bg-white/18 text-white' : 'text-white/80 hover:bg-white/12 hover:text-white',
                    )}
                  >
                    <span>{s}x</span>
                    {speed === s && <IconCheck width={13} height={13} className="text-[#4da3ff]" />}
                  </button>
                ))}
              </div>
            )}
          </div>

          {canPip && (
            <button
              type="button"
              aria-label="画中画"
              onClick={togglePip}
              className="grid size-8 shrink-0 place-items-center rounded-full text-white/85 transition-[background-color,color,transform] duration-150 ease-spring hover:bg-white/14 hover:text-white active:scale-90 max-sm:hidden"
            >
              <IconPip width={15} height={15} />
            </button>
          )}

          <a
            href={src}
            download={downloadName}
            target="_blank"
            rel="noopener noreferrer"
            aria-label="下载视频"
            className="grid size-8 shrink-0 place-items-center rounded-full text-white/85 transition-[background-color,color,transform] duration-150 ease-spring hover:bg-white/14 hover:text-white active:scale-90"
          >
            <IconDownload width={15} height={15} />
          </a>

          <button
            type="button"
            aria-label={isFullscreen ? '退出全屏' : '全屏'}
            onClick={toggleFullscreen}
            className="grid size-8 shrink-0 place-items-center rounded-full text-white/85 transition-[background-color,color,transform] duration-150 ease-spring hover:bg-white/14 hover:text-white active:scale-90"
          >
            {isFullscreen ? <IconMinimize2 width={15} height={15} /> : <IconMaximize2 width={15} height={15} />}
          </button>
        </div>
      </div>
    </div>
  )
}

export function AudioPlayer({
  src,
  title,
  className,
}: {
  src: string
  title?: string
  className?: string
}): JSX.Element {
  const audioRef = useRef<HTMLAudioElement>(null)
  const [playing, setPlaying] = useState(false)
  const [currentTime, setCurrentTime] = useState(0)
  const [duration, setDuration] = useState(0)
  const [bufferedRatio, setBufferedRatio] = useState(0)
  const [volume, setVolume] = useState(1)
  const [muted, setMuted] = useState(false)
  const [speed, setSpeed] = useState<number>(1)

  const displayTitle = useMemo(() => title || inferFilenameFromSrc(src) || '音频片段', [title, src])

  const togglePlay = useCallback(() => {
    const a = audioRef.current
    if (!a) return
    if (a.paused || a.ended) {
      void a.play().catch(() => {})
    } else {
      a.pause()
    }
  }, [])

  const seekTo = useCallback((nextTime: number) => {
    const a = audioRef.current
    if (!a) return
    const clamped = Math.max(0, Math.min(Number.isFinite(a.duration) ? a.duration : nextTime, nextTime))
    a.currentTime = clamped
    setCurrentTime(clamped)
  }, [])

  const toggleMute = useCallback(() => {
    const a = audioRef.current
    if (!a) return
    const nextMuted = !a.muted && a.volume > 0 ? true : !a.muted
    a.muted = nextMuted
    if (!nextMuted && a.volume === 0) {
      a.volume = 0.8
      setVolume(0.8)
    }
    setMuted(nextMuted)
  }, [])

  const changeVolume = useCallback((val: number) => {
    const a = audioRef.current
    if (!a) return
    a.volume = val
    a.muted = val === 0
    setVolume(val)
    setMuted(val === 0)
  }, [])

  const cycleSpeed = useCallback(() => {
    const curIdx = PLAYBACK_SPEEDS.indexOf(speed as (typeof PLAYBACK_SPEEDS)[number])
    const next = PLAYBACK_SPEEDS[(curIdx + 1) % PLAYBACK_SPEEDS.length]
    const a = audioRef.current
    if (a) a.playbackRate = next
    setSpeed(next)
  }, [speed])

  return (
    <div
      tabIndex={0}
      role="region"
      aria-label={`音频播放器: ${displayTitle}`}
      data-qj-media-host="1"
      data-qj-player="audio"
      onPointerDown={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        if (e.key === ' ' || e.key.toLowerCase() === 'k') {
          e.preventDefault()
          e.stopPropagation()
          togglePlay()
        } else if (e.key === 'ArrowLeft') {
          e.preventDefault()
          e.stopPropagation()
          seekTo(currentTime - 5)
        } else if (e.key === 'ArrowRight') {
          e.preventDefault()
          e.stopPropagation()
          seekTo(currentTime + 5)
        } else if (e.key.toLowerCase() === 'm') {
          e.preventDefault()
          e.stopPropagation()
          toggleMute()
        }
      }}
      className={cn(
        'glass-float my-2.5 flex items-center gap-3 rounded-2xl px-3.5 py-2.5 outline-none select-none focus-visible:ring-2 focus-visible:ring-accent sm:gap-3.5 sm:px-4 sm:py-3',
        className,
      )}
    >
      <audio
        ref={audioRef}
        src={src}
        preload="metadata"
        data-qj-media-internal="1"
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        onEnded={() => setPlaying(false)}
        onLoadedMetadata={(e) => {
          const a = e.currentTarget
          setDuration(Number.isFinite(a.duration) ? a.duration : 0)
          setBufferedRatio(readBufferedEnd(a))
        }}
        onDurationChange={(e) => {
          const a = e.currentTarget
          setDuration(Number.isFinite(a.duration) ? a.duration : 0)
        }}
        onTimeUpdate={(e) => {
          const a = e.currentTarget
          setCurrentTime(a.currentTime)
          setBufferedRatio(readBufferedEnd(a))
        }}
        onProgress={(e) => setBufferedRatio(readBufferedEnd(e.currentTarget))}
        onVolumeChange={(e) => {
          setVolume(e.currentTarget.volume)
          setMuted(e.currentTarget.muted)
        }}
      />

      {/* Spring Play/Pause Button */}
      <button
        type="button"
        aria-label={playing ? '暂停音频' : '播放音频'}
        onClick={togglePlay}
        className="grid size-10 shrink-0 place-items-center rounded-full bg-accent text-accent-contrast shadow-[0_3px_10px_color-mix(in_oklab,var(--accent)_34%,transparent)] transition-[background-color,transform] duration-150 ease-spring hover:scale-105 hover:bg-accent-hover active:scale-92"
      >
        {playing ? (
          <IconPause width={17} height={17} fill="currentColor" />
        ) : (
          <IconPlay width={17} height={17} fill="currentColor" className="translate-x-[1px]" />
        )}
      </button>

      {/* Live 4-bar waveform / equalizer + title + scrub timeline */}
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            {/* Animated 4-bar live equalizer */}
            <div aria-hidden className="flex h-3.5 shrink-0 items-end gap-[2.5px]">
              {[
                { h: '45%', dur: '0.66s', delay: '0s' },
                { h: '85%', dur: '0.52s', delay: '-0.22s' },
                { h: '60%', dur: '0.74s', delay: '-0.38s' },
                { h: '38%', dur: '0.58s', delay: '-0.14s' },
              ].map((bar, idx) => (
                <span
                  key={idx}
                  style={
                    playing
                      ? {
                          height: '100%',
                          animation: `qj-eq-bar ${bar.dur} var(--ease-in-out) ${bar.delay} infinite`,
                        }
                      : { height: bar.h }
                  }
                  className={cn(
                    'w-[2.5px] origin-bottom rounded-full bg-accent transition-[height,opacity] duration-200',
                    playing ? 'opacity-100' : 'opacity-45',
                  )}
                />
              ))}
            </div>
            <span className="truncate text-[12.5px] font-medium text-ink">{displayTitle}</span>
          </div>

          <span className="tabular shrink-0 font-mono text-[11px] text-ink-3">
            {formatMediaTime(currentTime)} <span className="opacity-50">/</span> {formatMediaTime(duration)}
          </span>
        </div>

        <ScrubTimeline
          currentTime={currentTime}
          duration={duration}
          bufferedRatio={bufferedRatio}
          onSeek={seekTo}
          tone="adaptive"
          label="音频进度"
        />
      </div>

      {/* Right utility cluster: mute/volume, speed cycling pill, download */}
      <div className="flex shrink-0 items-center gap-0.5">
        <span className="max-xs:hidden">
          <VolumeControl volume={volume} muted={muted} onToggleMute={toggleMute} onVolumeChange={changeVolume} tone="adaptive" />
        </span>

        <button
          type="button"
          aria-label={`播放倍速 ${speed}x（点击切换）`}
          onClick={cycleSpeed}
          className="tabular inline-flex h-7 items-center justify-center rounded-full border border-line-subtle bg-inset px-2 text-[11px] font-semibold text-ink-2 transition-[background-color,color,transform] duration-150 ease-spring hover:bg-hover hover:text-ink active:scale-94"
        >
          {speed}x
        </button>

        <a
          href={src}
          download={displayTitle}
          target="_blank"
          rel="noopener noreferrer"
          aria-label="下载音频"
          className="grid size-8 shrink-0 place-items-center rounded-full text-ink-3 transition-[background-color,color,transform] duration-150 ease-spring hover:bg-hover hover:text-ink active:scale-90"
        >
          <IconDownload width={15} height={15} />
        </a>
      </div>
    </div>
  )
}

interface MountedPlayerEntry {
  host: HTMLDivElement
  reactRoot: Root
  prevDisplay: string
  attCard: HTMLElement | null
  attBar: HTMLElement | null
  prevBarDisplay: string
}

/**
 * Progressive DOM enhancer that upgrades raw `<video>` and `<audio>` elements inside rendered
 * preview / share / html-block containers into custom frosted-glass `VideoPlayer` / `AudioPlayer`
 * instances, while skipping active raw source inputs and cleanly tearing down React roots.
 */
export function mountMediaPlayers(root: HTMLElement | null): () => void {
  if (!root || typeof document === 'undefined') return () => {}

  const mounted = new Map<HTMLMediaElement, MountedPlayerEntry>()
  let disposed = false
  let rafId = 0

  const unmountRootSafely = (r: Root) => {
    queueMicrotask(() => {
      try {
        r.unmount()
      } catch {}
    })
  }

  const scan = () => {
    if (disposed) return

    // Reclaim any players whose original element or host was removed by block patching / innerHTML updates
    for (const [el, entry] of mounted) {
      if (!el.isConnected || !entry.host.isConnected) {
        if (entry.host.isConnected) entry.host.remove()
        unmountRootSafely(entry.reactRoot)
        mounted.delete(el)
      }
    }

    const candidates: HTMLMediaElement[] = []
    if (root instanceof HTMLVideoElement || root instanceof HTMLAudioElement) candidates.push(root)
    root.querySelectorAll<HTMLMediaElement>('video, audio').forEach((n) => candidates.push(n))

    for (const el of candidates) {
      if (mounted.has(el)) continue
      if (el.hasAttribute('data-qj-media-mounted') || el.hasAttribute('data-qj-media-internal')) continue
      if (el.closest('[data-qj-media-host], .cm-editor, .ink-html-editor, textarea, input')) continue

      const src =
        el.getAttribute('src')?.trim() ||
        el.querySelector('source[src]')?.getAttribute('src')?.trim() ||
        el.currentSrc?.trim() ||
        el.src?.trim() ||
        ''
      if (!src) continue

      const attCard = el.closest<HTMLElement>('.qj-att-card')
      const attBar = attCard?.querySelector<HTMLElement>(':scope > .qj-att-bar') ?? null
      const title =
        el.getAttribute('title')?.trim() ||
        el.getAttribute('aria-label')?.trim() ||
        attCard?.querySelector('.qj-att-name')?.textContent?.trim() ||
        el.closest('figure')?.querySelector('figcaption')?.textContent?.trim() ||
        undefined

      try {
        el.pause()
      } catch {}

      const prevDisplay = el.style.display
      el.setAttribute('data-qj-media-mounted', '1')
      el.style.display = 'none'

      let prevBarDisplay = ''
      if (attCard) attCard.setAttribute('data-qj-att-upgraded', '1')
      if (attBar) {
        prevBarDisplay = attBar.style.display
        attBar.style.display = 'none'
      }

      const host = document.createElement('div')
      host.setAttribute('data-qj-media-host', '1')
      host.contentEditable = 'false'
      el.parentNode?.insertBefore(host, el.nextSibling)

      const reactRoot = createRoot(host)
      if (el.tagName.toLowerCase() === 'video') {
        const poster = el.getAttribute('poster')?.trim() || undefined
        reactRoot.render(<VideoPlayer src={src} poster={poster} title={title} />)
      } else {
        reactRoot.render(<AudioPlayer src={src} title={title} />)
      }

      mounted.set(el, { host, reactRoot, prevDisplay, attCard, attBar, prevBarDisplay })
    }
  }

  scan()

  const mo =
    typeof MutationObserver !== 'undefined'
      ? new MutationObserver((mutations) => {
          if (disposed) return
          const relevant = mutations.some((m) => !(m.target instanceof Element && m.target.closest('[data-qj-media-host]')))
          if (!relevant) return
          if (rafId) return
          rafId = window.requestAnimationFrame(() => {
            rafId = 0
            scan()
          })
        })
      : null

  mo?.observe(root, { childList: true, subtree: true })

  return () => {
    disposed = true
    if (rafId) window.cancelAnimationFrame(rafId)
    mo?.disconnect()
    for (const [el, entry] of mounted) {
      entry.host.remove()
      el.style.display = entry.prevDisplay
      el.removeAttribute('data-qj-media-mounted')
      if (entry.attCard) entry.attCard.removeAttribute('data-qj-att-upgraded')
      if (entry.attBar) entry.attBar.style.display = entry.prevBarDisplay
      unmountRootSafely(entry.reactRoot)
    }
    mounted.clear()
  }
}
