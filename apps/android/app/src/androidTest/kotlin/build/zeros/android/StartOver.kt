package build.zeros.android

import org.junit.rules.ExternalResource

/** Around the rule that starts [SampleActivity], so no test finds what another one left there. */
class StartOver : ExternalResource() {
    override fun before() = SampleActivity.startOver()

    override fun after() = SampleActivity.startOver()
}
