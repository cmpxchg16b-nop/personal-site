import SatelliteBackground from "@/components/satellite/SatelliteBackground";
import HomeGlitch from "@/components/homeGlitch";
import { HOME_GLITCH_TARGET_CLASS } from "@/components/homeGlitchTarget";
import HomeScrollScene from "@/components/HomeScrollScene";
import { HomeTransitionProvider } from "@/components/homeTransitionProvider";
import HeroSection from "@/components/HeroSection";
import LiveSection from "@/components/LiveSection";
import AboutSection from "@/components/AboutSection";
import PostsSection from "@/components/PostsSection";
import ProjectsSection from "@/components/ProjectsSection";
import ContactSection from "@/components/ContactSection";
import SiteFooter from "@/components/SiteFooter";
import CommentZone from "@/components/CommentZone";

// The home page stacks the site's sections. All copy is placeholder text from
// the translation bundles (see src/i18n/locales).
export default function Home() {
  return (
    <HomeTransitionProvider>
      {/* Fixed three.js backdrop: Earth seen from a satellite flying a
          configurable orbit, painted behind the whole page (z-index -1).
          Trajectory, attitude, camera offset, spin and lighting are all
          props — see src/components/satellite/types.ts. The glitch transition
          slices it along with the hero, so it carries the glitch target class;
          the effect reaches it from anywhere in the document. */}
      <SatelliteBackground className={HOME_GLITCH_TARGET_CLASS} />
      <HomeGlitch />
      <HomeScrollScene hero={<HeroSection />}>
        <LiveSection />
        <AboutSection />
        <PostsSection />
        <ProjectsSection />
        <ContactSection />
        <CommentZone />
        <SiteFooter />
      </HomeScrollScene>
    </HomeTransitionProvider>
  );
}
