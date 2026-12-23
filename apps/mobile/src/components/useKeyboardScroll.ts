import { useCallback, useEffect, useRef } from 'react';
import {
  Keyboard,
  Platform,
  TextInput,
  type HostInstance,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
} from 'react-native';

const FOCUS_MARGIN = 24;
const KEYBOARD_SETTLE_MS = 80;

type ScrollableRef = {
  getNativeScrollRef?: () => HostInstance | null | undefined;
  scrollTo?: (options: { y: number; animated: boolean }) => void;
  scrollToOffset?: (options: { offset: number; animated: boolean }) => void;
};

/**
 * Android edge-to-edge does not resize the window for the keyboard. Pair this
 * with Screen's KeyboardAvoidingView so a focused input inside a ScrollView or
 * FlatList is scrolled above the keyboard once it is on screen.
 */
export function useKeyboardScroll<T extends ScrollableRef>() {
  const scrollRef = useRef<T | null>(null);
  const offsetRef = useRef(0);

  const onScroll = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      offsetRef.current = event.nativeEvent.contentOffset.y;
    },
    [],
  );

  useEffect(() => {
    if (Platform.OS !== 'android') return;

    let timer: ReturnType<typeof setTimeout> | null = null;

    const ensureFocusedInputVisible = () => {
      timer = null;
      const scroll = scrollRef.current;
      if (!scroll) return;
      const focused = TextInput.State.currentlyFocusedInput();
      const viewport = scroll.getNativeScrollRef?.();
      if (!focused || !viewport) return;

      focused.measureInWindow((_fx, fy, _fw, fh) => {
        viewport.measureInWindow((_vx, vy, _vw, vh) => {
          if (scrollRef.current !== scroll) return;
          const overlap = fy + fh + FOCUS_MARGIN - (vy + vh);
          if (overlap <= 0) return;
          const target = offsetRef.current + overlap;
          if (scroll.scrollTo) {
            scroll.scrollTo({ y: target, animated: true });
          } else {
            scroll.scrollToOffset?.({ offset: target, animated: true });
          }
        });
      });
    };

    const subscription = Keyboard.addListener('keyboardDidShow', () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(ensureFocusedInputVisible, KEYBOARD_SETTLE_MS);
    });

    return () => {
      if (timer) clearTimeout(timer);
      subscription.remove();
    };
  }, []);

  return { scrollRef, onScroll };
}
