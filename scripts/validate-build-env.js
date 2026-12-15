const fs = require('fs');
const path = require('path');

console.log('🔍 Validating Build Environment...');

// 1. Validate Gradle Version
const gradleWrapperPath = path.join(__dirname, '..', 'android', 'gradle', 'wrapper', 'gradle-wrapper.properties');

if (fs.existsSync(gradleWrapperPath)) {
    const gradleConfig = fs.readFileSync(gradleWrapperPath, 'utf8');
    const match = gradleConfig.match(/distributionUrl=.*gradle-([0-9.]+)-bin\.zip/);
    if (match) {
        const gradleVersion = match[1];
        // Enforce strict Gradle 9.0.0 for Expo SDK 55 compatibility (#637)
        if (gradleVersion !== '9.0.0') {
            console.error(`❌ CRITICAL ERROR: Incompatible Gradle version: ${gradleVersion}`);
            console.error(`   Required: 9.0.0 (Expo SDK 55's template; required for its autolinking)`);
            console.error(`   Fix: Update android/gradle/wrapper/gradle-wrapper.properties to use gradle-9.0.0-bin.zip`);
            process.exit(1);
        } else {
            console.log('✅ Gradle version 9.0.0 confirmed.');
        }
    } else {
        console.warn('⚠️ Could not parse Gradle version from wrapper properties.');
    }
} else {
    console.warn('⚠️ Gradle wrapper properties not found (skipping Gradle check).');
}

// 2. Validate Key Dependencies
const packageJsonPath = path.join(__dirname, '..', 'package.json');
const packageJson = require(packageJsonPath);

// Auto-read critical versions from package.json itself so this never goes stale.
// Only enforce that these keys exist and are non-empty.
const criticalDeps = [
    'react-native',
    'react',
    'expo',
    'typescript',
    '@types/react',
];

let depErrors = false;

criticalDeps.forEach((pkg) => {
    const installedVer = packageJson.dependencies[pkg] || packageJson.devDependencies[pkg];
    if (!installedVer) {
        console.error(`❌ Missing critical dependency: ${pkg}`);
        depErrors = true;
    } else {
        console.log(`  ✅ ${pkg}: ${installedVer}`);
    }
});

if (depErrors) {
    console.error('❌ Build environment validation FAILED.');
    process.exit(1);
}

console.log('✅ Build environment valid.');
process.exit(0);
