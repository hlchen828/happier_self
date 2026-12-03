module.exports = {
    expo: {
        name: 'Happier (local override)',
        updates: { enabled: true, url: 'https://retired.example.test/ota', checkAutomatically: 'ON_LOAD' },
        plugins: [['expo-updates', { nativeDebug: true }]],
        ios: {
            infoPlist: {
                NSPhotoLibraryUsageDescription: 'Local override: access photos for sharing.',
            },
        },
    },
};

