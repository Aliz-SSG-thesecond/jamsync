const { withAppBuildGradle } = require('@expo/config-plugins');

/**
 * Lets prebuild-generated Android builds sign release APKs with a real
 * keystore when JAMSYNC_ANDROID_KEYSTORE is set. Otherwise release builds keep
 * the template's debug signing so internal test APKs remain installable.
 */
function addReleaseSigning(contents) {
  const signingConfigs = `    signingConfigs {
        debug {
            storeFile file('debug.keystore')
            storePassword 'android'
            keyAlias 'androiddebugkey'
            keyPassword 'android'
        }
    }`;
  const signingConfigsWithRelease = `    signingConfigs {
        debug {
            storeFile file('debug.keystore')
            storePassword 'android'
            keyAlias 'androiddebugkey'
            keyPassword 'android'
        }
        if (System.getenv('JAMSYNC_ANDROID_KEYSTORE')) {
            release {
                storeFile file(System.getenv('JAMSYNC_ANDROID_KEYSTORE'))
                storePassword System.getenv('JAMSYNC_ANDROID_KEYSTORE_PASSWORD')
                keyAlias System.getenv('JAMSYNC_ANDROID_KEY_ALIAS')
                keyPassword System.getenv('JAMSYNC_ANDROID_KEY_PASSWORD')
            }
        }
    }`;
  if (!contents.includes(signingConfigs)) {
    throw new Error('Could not find expected signingConfigs block in Android app/build.gradle');
  }

  const debugReleaseSigning = `            // Caution! In production, you need to generate your own keystore file.
            // see https://reactnative.dev/docs/signed-apk-android.
            signingConfig signingConfigs.debug`;
  const releaseSigning = `            // Use the release keystore when configured; test builds fall back to
            // the debug key so internal APKs still install on phones.
            signingConfig System.getenv('JAMSYNC_ANDROID_KEYSTORE') ? signingConfigs.release : signingConfigs.debug`;
  if (!contents.includes(debugReleaseSigning)) {
    throw new Error('Could not find expected release signingConfig in Android app/build.gradle');
  }

  return contents
    .replace(signingConfigs, signingConfigsWithRelease)
    .replace(debugReleaseSigning, releaseSigning);
}

module.exports = function withAndroidReleaseSigning(config) {
  return withAppBuildGradle(config, (config) => {
    if (config.modResults.language !== 'groovy') {
      throw new Error('withAndroidReleaseSigning only supports Groovy build.gradle files');
    }
    config.modResults.contents = addReleaseSigning(config.modResults.contents);
    return config;
  });
};
