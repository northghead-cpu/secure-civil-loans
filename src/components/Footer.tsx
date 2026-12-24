import { Link } from "react-router-dom";
import { riverbancMark } from "@/assets/riverbanc-mark";

const Footer = () => {
  return (
    <footer className="bg-primary py-12">
      <div className="container mx-auto px-4 lg:px-8">
        <div className="grid md:grid-cols-4 gap-8 mb-8">
          <div>
            <Link to="/" className="flex items-center gap-2 mb-4">
              <img src={riverbancMark} alt="" aria-hidden="true" className="h-8 w-8 object-contain shrink-0" />
              <span className="font-display text-lg font-bold text-primary-foreground">Riverbanc</span>
            </Link>
            <p className="text-primary-foreground/50 text-sm leading-relaxed">
              A technology platform helping Zambia's salaried employees compare loan options from participating financial institutions.
            </p>
          </div>

          <div>
            <h4 className="font-display font-semibold text-primary-foreground text-sm mb-4">Platform</h4>
            <div className="space-y-2">
              <Link to="/compare" className="block text-primary-foreground/50 text-sm hover:text-accent transition-colors">Compare Loans</Link>
              <Link to="/apply" className="block text-primary-foreground/50 text-sm hover:text-accent transition-colors">Get Started</Link>
              <Link to="/#how-it-works" className="block text-primary-foreground/50 text-sm hover:text-accent transition-colors">How It Works</Link>
              <Link to="/support" className="block text-primary-foreground/50 text-sm hover:text-accent transition-colors">Customer Support</Link>
            </div>
          </div>

          <div>
            <h4 className="font-display font-semibold text-primary-foreground text-sm mb-4">Legal & privacy</h4>
            <div className="space-y-2">
              <Link to="/terms" className="block text-primary-foreground/50 text-sm hover:text-accent transition-colors">Terms of Service</Link>
              <Link to="/privacy-policy" className="block text-primary-foreground/50 text-sm hover:text-accent transition-colors">Privacy Policy</Link>
              <Link to="/retention-policy" className="block text-primary-foreground/50 text-sm hover:text-accent transition-colors">Data Retention Policy</Link>
              <Link to="/delete-account" className="block text-primary-foreground/50 text-sm hover:text-accent transition-colors">Account Deletion</Link>
            </div>
          </div>

          <div>
            <h4 className="font-display font-semibold text-primary-foreground text-sm mb-4">Contact</h4>
            <div className="space-y-2 text-primary-foreground/50 text-sm">
              <a href="mailto:support@riverbanc.co.zm" className="block hover:text-accent transition-colors">support@riverbanc.co.zm</a>
              <a href="tel:+260961874540" className="block hover:text-accent transition-colors">+260 961 874 540</a>
              <p>Lusaka, Zambia</p>
            </div>
          </div>
        </div>

        <div className="border-t border-primary-foreground/10 pt-6 text-center space-y-2">
          <p className="text-primary-foreground/40 text-xs">
            © {new Date().getFullYear()} Riverbanc Technology Limited. All rights reserved.
          </p>
          <p className="text-primary-foreground/40 text-xs max-w-3xl mx-auto leading-relaxed">
            Riverbanc is a technology platform, not a bank or lender. Loan products are provided and lending decisions are made by participating financial institutions.
          </p>
        </div>
      </div>
    </footer>
  );
};

export default Footer;
