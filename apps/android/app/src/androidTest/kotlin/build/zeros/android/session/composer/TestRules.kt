package build.zeros.android.session.composer

import build.zeros.composer.intake.IntakeRules

/** A small part of the rules, with a limit that a test can reach. */
internal val TestRules =
    IntakeRules(mostBytes = 100_000) { name, kind -> !name.endsWith(".zip") && kind != "application/zip" }
