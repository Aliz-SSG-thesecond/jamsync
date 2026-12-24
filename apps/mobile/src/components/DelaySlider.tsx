import React, { useRef, useState } from 'react';
import { StyleSheet, View, type GestureResponderEvent } from 'react-native';

import { colors } from '@/theme';

interface DelaySliderProps {
  value: number;
  min: number;
  max: number;
  step: number;
  onSlide: (value: number) => void;
  onCommit: (value: number) => void;
}

function snapValue(raw: number, min: number, max: number, step: number): number {
  const clamped = Math.max(min, Math.min(max, raw));
  const steps = Math.round((clamped - min) / step);
  return Math.max(min, Math.min(max, min + steps * step));
}

/**
 * Dependency-free slider for the headset delay control. Drag previews a
 * value and commits once on release, so playback seeks at most once per
 * adjustment instead of once per pixel during the drag.
 */
export function DelaySlider({ value, min, max, step, onSlide, onCommit }: DelaySliderProps) {
  const [width, setWidth] = useState(0);
  const [draft, setDraft] = useState<number | null>(null);
  const startPageXRef = useRef(0);
  const startValueRef = useRef(value);
  const latestRef = useRef<number | null>(null);

  const beginTouch = (event: GestureResponderEvent) => {
    if (width <= 0) return;
    const { locationX, pageX } = event.nativeEvent;
    const tapped = snapValue(
      min + (locationX / width) * (max - min),
      min,
      max,
      step,
    );
    startPageXRef.current = pageX;
    startValueRef.current = tapped;
    latestRef.current = tapped;
    setDraft(tapped);
    onSlide(tapped);
  };

  const moveTouch = (event: GestureResponderEvent) => {
    if (width <= 0 || latestRef.current === null) return;
    const dx = event.nativeEvent.pageX - startPageXRef.current;
    const next = snapValue(
      startValueRef.current + (dx / width) * (max - min),
      min,
      max,
      step,
    );
    latestRef.current = next;
    setDraft(next);
    onSlide(next);
  };

  const finishTouch = () => {
    const finalValue = latestRef.current;
    latestRef.current = null;
    setDraft(null);
    if (finalValue !== null) onCommit(finalValue);
  };

  const displayValue = draft ?? value;
  const ratio = max > min ? (displayValue - min) / (max - min) : 0;
  const percent = Math.max(0, Math.min(1, ratio)) * 100;
  const centerPercent = max > min ? ((0 - min) / (max - min)) * 100 : 50;
  const fillLeft = Math.min(centerPercent, percent);
  const fillWidth = Math.abs(percent - centerPercent);

  return (
    <View
      onLayout={(event) => setWidth(event.nativeEvent.layout.width)}
      style={styles.hitArea}
      accessible
      accessibilityRole="adjustable"
      accessibilityLabel="Headphone output delay"
      accessibilityHint="Positive values play this phone ahead to make up for headphone lag"
      accessibilityValue={{
        min,
        max,
        now: displayValue,
        text:
          displayValue === 0
            ? '0 milliseconds'
            : `${displayValue > 0 ? '+' : ''}${displayValue} milliseconds`,
      }}
      accessibilityActions={[
        { name: 'increment', label: 'Increase delay compensation' },
        { name: 'decrement', label: 'Decrease delay compensation' },
      ]}
      onAccessibilityAction={(event) => {
        const action = event.nativeEvent.actionName;
        if (action !== 'increment' && action !== 'decrement') return;
        const next = snapValue(
          displayValue + (action === 'increment' ? step : -step),
          min,
          max,
          step,
        );
        onSlide(next);
        onCommit(next);
      }}
      onStartShouldSetResponder={() => true}
      onMoveShouldSetResponder={() => true}
      onResponderTerminationRequest={() => false}
      onResponderGrant={beginTouch}
      onResponderMove={moveTouch}
      onResponderRelease={finishTouch}
      onResponderTerminate={finishTouch}
    >
      <View style={styles.track} pointerEvents="none">
        <View style={[styles.fill, { left: `${fillLeft}%`, width: `${fillWidth}%` }]} />
      </View>
      <View style={[styles.centerMark, { left: `${centerPercent}%` }]} pointerEvents="none" />
      <View style={[styles.thumb, { left: `${percent}%` }]} pointerEvents="none" />
    </View>
  );
}

const THUMB_SIZE = 22;

const styles = StyleSheet.create({
  hitArea: {
    height: 44,
    justifyContent: 'center',
  },
  track: {
    height: 4,
    borderRadius: 2,
    overflow: 'hidden',
    backgroundColor: colors.border,
  },
  fill: {
    position: 'absolute',
    top: 0,
    bottom: 0,
    backgroundColor: colors.lime,
  },
  centerMark: {
    position: 'absolute',
    top: 14,
    width: 2,
    height: 16,
    marginLeft: -1,
    borderRadius: 1,
    backgroundColor: colors.borderStrong,
  },
  thumb: {
    position: 'absolute',
    top: (44 - THUMB_SIZE) / 2,
    width: THUMB_SIZE,
    height: THUMB_SIZE,
    marginLeft: -THUMB_SIZE / 2,
    borderRadius: THUMB_SIZE / 2,
    backgroundColor: colors.text,
    borderWidth: 2,
    borderColor: colors.lime,
  },
});
