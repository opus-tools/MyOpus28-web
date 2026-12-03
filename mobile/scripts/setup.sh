#!/usr/bin/env bash
# Installs Expo SDK 58 and every dependency at the versions that SDK expects.
# Run once locally, then commit package.json and package-lock.json so CI builds are repeatable.
set -euo pipefail
cd "$(dirname "$0")/.."
npm install expo@~58.0.0
npx expo install react react-dom react-native react-native-web @expo/metro-runtime \
  react-native-screens react-native-safe-area-context expo-status-bar expo-secure-store \
  expo-local-authentication @expo/vector-icons
npm install @react-navigation/native @react-navigation/native-stack @react-navigation/bottom-tabs
npx expo install --fix
